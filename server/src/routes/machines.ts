import { mutateAndRevalidateMachineGroupAccess } from '../ws/machine-group-revalidation.js';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { requireAuth } from '../security/authorization.js';
import { logAudit } from '../security/audit.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import { invalidateMachineAdmissionCacheAndNotify } from '../share/machine-admission-cache.js';
import { MACHINE_ACTION, MACHINE_DENIAL_REASON, evaluateMachineAction, type MachineAccessSource } from '../../../shared/machine-access-policy.js';
import { listMachineActionAudit } from '../security/machine-exec-audit.js';
import {
  NODE_ROLE,
  MACHINE_EXTERNAL_MCP_GROUP_MAX_ID_LENGTH,
  MACHINE_EXTERNAL_MCP_GROUP_MAX_ITEMS,
  MACHINE_EXTERNAL_MCP_GROUP_MAX_SUMMARY_LENGTH,
  MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY,
  MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE,
  MACHINE_LIST_INCLUDE_EXTERNAL_MCP_QUERY,
  MACHINE_LIST_INCLUDE_EXTERNAL_MCP_VALUE,
  MACHINE_LIST_MAX_ITEMS_ENV,
  MACHINE_LIST_MAX_ITEMS_QUERY,
  MACHINE_PRESENCE_STALENESS_MS,
  MACHINE_PRESENCE_STATUS,
  resolveMachineListMaxItems,
  canonicalMachineOs,
  type MachineAccessRole,
  type MachineExternalMcpGroupSummary,
  type MachineSummary,
  pickDaemonMachineListItem,
} from '../../../shared/remote-exec.js';
import { validateExternalMcpCatalogFrame } from '../../../shared/external-mcp.js';
import { resolveEffectivePresenceBatch, resolveEffectivePresenceState, type EffectivePresenceResult } from '../util/presence-route.js';
import {
  MACHINE_HOST_LINK_ERROR,
  MACHINE_HOST_LINK_ROUTE,
  MACHINE_REASONS,
  normalizeMachineDisplayName,
} from '../../../shared/machine-reference.js';
import {
  normalizeServerRemarkInput,
  sanitizeServerRemarkForRead,
} from '../../../shared/server-remark.js';
import {
  listAccessibleControlledMachines,
  listHostCliControlledMachines,
  resolveControlledMachineManagementAccess,
  resolveHostCliControlledMachineOperatorAccess,
} from '../share/machine-access.js';
import {
  resolveHostCliControlPolicy,
  type HostCliControlPolicy,
} from '../share/host-cli-control.js';
import { validateControlledNodeCapabilities } from '../../../shared/controlled-node-capabilities.js';
import {
  compareImcodesVersions,
  isImcodesVersionOutdated,
  parseImcodesVersion,
} from '../../../shared/imcodes-version.js';
import { supportsControlledNodeWorkerRefresh } from '../../../shared/controlled-node-worker-refresh.js';
import { acquireMachineGroupShareBoundaryLockTx } from '../security/server-share-boundary.js';
import {
  assertEnterpriseSchemaGuardInTx,
  getLoadedEnterpriseServerPlugin,
  getPresenceRouteStore,
  isEnterpriseSchemaGuardHttpError,
  resolveEnterpriseAccountMachineListLimit,
} from '../enterprise-host.js';

class DeskBindingRouteAbortError extends Error {
  constructor(
    public readonly status: 403 | 404 | 409 | 503,
    public readonly code: string,
    public readonly reason?: string,
  ) {
    super(code);
  }
}
import { randomUUID } from 'node:crypto';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import {
  CONTROLLED_NODE_AUTO_UNLOCK_ACTION,
  CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY,
  CONTROLLED_NODE_AUTO_UNLOCK_ERROR,
  CONTROLLED_NODE_AUTO_UNLOCK_LIMITS,
} from '../../../shared/controlled-node-auto-unlock.js';
import {
  cancelPendingAutoUnlock,
  registerPendingAutoUnlock,
} from '../ws/auto-unlock-registry.js';
import { backfillCanonicalHosts } from '../services/remote-desktop-host-identity.js';
import {
  MACHINE_HOST_LINK_AUDIT,
  hostIdentitiesConflict,
  isOwnedHostDaemon,
  setControlledNodeHost,
} from '../services/controlled-node-host-link.js';
import { isControlledNodeId } from '../../../shared/controlled-node-identity.js';
import {
  AUTHORITY_DENIAL_HEADER,
  PERMISSION_DENIED_REASON,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../../shared/shared-machine-authority.js';
import { listActorOperableMachineAccess, resolveMachineOperationalUserWithReason } from '../share/shared-machine-authority.js';
import { daemonScopeFailure, isSharedOrContributedServer, resolveDaemonCallerAuthority, type DaemonCallerAuthority } from '../security/daemon-scope.js';
import { isPrivateDeviceBlockedForActorOnSource } from '../security/server-share-boundary.js';
import {
  CONTROLLED_NODE_UPGRADE_STATUS,
  DAEMON_UPGRADE_DELIVERY_STATUS,
  DAEMON_UPGRADE_SOURCE,
  isWithinControlledNodeReconnectWindow,
  type ControlledNodeUpgradeStatus,
} from '../../../shared/daemon-upgrade.js';
import {
  CONTROLLED_NODE_WORKER_REFRESH_PHASE,
  pickLatestControlledNodeWorkerRefresh,
  type ControlledNodeWorkerRefreshPhase,
} from '../../../shared/controlled-node-worker-refresh.js';
import {
  CONTROLLED_NODE_ABI_EDGE,
  normalizeControlledNodeAbiProfile,
} from '../../../shared/controlled-node-abi.js';
import {
  resolveControlledNodeUpgradeArtifactAvailability,
  type ControlledNodeResolvedUpgradeArtifactAvailability,
} from '../services/controlled-node-artifact-catalog.js';
import {
  evaluateWindowsControlledNodeTransition,
  hasWindowsControlledNodeTransitionConfig,
  resolveControlledNodeTransitionVersionAuthority,
} from '../services/windows-controlled-node-transition.js';

/** A node only has to reach its own disk, so this stays short. */
const AUTO_UNLOCK_TIMEOUT_MS = 15_000;

export const machinesRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string; nodeRole?: string; authServerId?: string };
}>();

type OwnerOrInteractiveCaller = Extract<DaemonCallerAuthority, { ok: true }>;

async function requireOwnerDaemonOrInteractiveUser<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  E extends { Bindings: Env; Variables?: any },
>(c: Context<E>): Promise<
  | { ok: true; caller: OwnerOrInteractiveCaller }
  | { ok: false; response: Response }
> {
  if (c.get('nodeRole' as never) === NODE_ROLE.CONTROLLED) {
    return { ok: false, response: c.json({ error: 'forbidden', reason: 'controlled_node_forbidden' }, 403) };
  }
  const authority = await resolveDaemonCallerAuthority(c, { denyParticipant: true });
  if (!authority.ok) return { ok: false, response: daemonScopeFailure(c, authority) };
  return { ok: true, caller: authority };
}

async function enforceDaemonTargetScope(
  db: Database,
  caller: OwnerOrInteractiveCaller,
  targetServerId: string,
  options: { targetOwnerUserId?: string | null; deskTeamId?: string; now: number },
): Promise<
  | { denied: Response }
  | { denied: null }
> {
  if (!caller.isDaemon || caller.kind !== 'owner_daemon') return { denied: null };
  const cliPolicy = await resolveHostCliControlPolicy(db, {
    sourceServerId: caller.sourceServerId,
    sourceOwnerUserId: caller.actorUserId,
    authorityKind: caller.hasTurnAuthority ? 'owner' : 'absent',
    now: options.now,
  });
  if (cliPolicy.enabled) {
    const cliTarget = await resolveHostCliControlledMachineOperatorAccess(db, cliPolicy, targetServerId);
    if (!cliTarget) {
      return {
        denied: new Response(JSON.stringify({ error: 'forbidden', reason: 'target_forbidden' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
      };
    }
    if (
      options.deskTeamId !== undefined
      && cliPolicy.mode !== 'owner_and_teams'
      && !cliPolicy.authorizedTeamIds.includes(options.deskTeamId)
    ) {
      return {
        denied: new Response(JSON.stringify({ error: 'forbidden', reason: 'target_forbidden' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
      };
    }
    return { denied: null };
  }
  if (await isPrivateDeviceBlockedForActorOnSource(db, {
    sourceServerId: caller.sourceServerId,
    actingUserId: caller.actorUserId,
    targetServerId,
    ...(options.targetOwnerUserId !== undefined ? { targetOwnerUserId: options.targetOwnerUserId } : {}),
    now: options.now,
  })) {
    return {
      denied: new Response(
        JSON.stringify({
          error: MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST,
          reason: MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST,
        }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      ),
    };
  }
  return { denied: null };
}

function summarizeExternalMcpGroupsForMachine(rawCatalog: unknown): MachineExternalMcpGroupSummary[] {
  let parsed: unknown = rawCatalog;
  if (typeof rawCatalog === 'string') {
    try {
      parsed = JSON.parse(rawCatalog) as unknown;
    } catch {
      return [];
    }
  }
  const validated = validateExternalMcpCatalogFrame(parsed);
  if (!validated.ok || validated.value.sources.length === 0) return [];
  const byGroup = new Map<string, { summary: string; toolNames: Set<string> }>();
  for (const source of validated.value.sources) {
    const id = source.group.id.trim().slice(0, MACHINE_EXTERNAL_MCP_GROUP_MAX_ID_LENGTH);
    if (!id) continue;
    const rawSummary = source.group.summary.trim().slice(0, MACHINE_EXTERNAL_MCP_GROUP_MAX_SUMMARY_LENGTH);
    const entry = byGroup.get(id) ?? { summary: rawSummary, toolNames: new Set<string>() };
    if (!entry.summary && rawSummary) entry.summary = rawSummary;
    for (const tool of source.tools) {
      if (tool.name) entry.toolNames.add(tool.name);
    }
    byGroup.set(id, entry);
  }
  return [...byGroup.entries()]
    .filter(([, entry]) => entry.toolNames.size > 0 && entry.summary.length > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, MACHINE_EXTERNAL_MCP_GROUP_MAX_ITEMS)
    .map(([id, entry]) => ({
      id,
      summary: entry.summary,
      toolCount: entry.toolNames.size,
    }));
}

/**
 * Shared access-scoped controlled-machine query + DTO mapping (F1: presence is
 * read from the DB `status`/`last_heartbeat_at`, NOT per-pod WsBridge). Both the
 * MCP `list_machines` tool and this HTTP route use this — they do not call each other.
 */
export async function listControlledMachines(
  db: Database,
  userId: string,
  nowMs: number,
  /** A shared-session participant driving the owner's agent: only machines they can operate themselves are listed. */
  delegatedActorUserId?: string,
  options?: { sourceServerId?: string; hostCliPolicy?: HostCliControlPolicy; maxItems?: number; includeExternalMcp?: boolean },
): Promise<{ machines: (MachineSummary & {
  nodeId: string;
  refName: string;
  displayName: string;
  execEnabled: boolean;
  accessRole: MachineAccessRole;
  /** Browser-only (never sent to a daemon, see DAEMON_MACHINE_LIST_SENT_KEYS): may THIS actor run commands / move files on the device? */
  canExecute: boolean;
  /** Browser-only live role hint; absent on legacy peers and daemon DTOs. */
  canRename?: boolean;
  /** Browser-only presence timestamps. The daemon list allowlist excludes these. */
  boundAtMs?: number;
  onlineSinceMs?: number;
  lastOfflineAtMs?: number;
  execGranted: boolean;
  accessSource?: MachineAccessSource;
  remoteDesktopHostId?: string;
  // Declared because it is emitted. It was not, so the daemon-strip list below
  // could omit it without a type error -- and every strict daemon then rejected
  // the whole machine list as malformed.
  hostServerId?: string;
  /** Bounded external MCP group summaries hosted by this online executable node. */
  externalMcpGroups?: MachineExternalMcpGroupSummary[];
})[]; overLimit: boolean }> {
  const maxItems = options?.maxItems ?? resolveMachineListMaxItems();
  const presenceStore = getPresenceRouteStore();
  const includeLeaseCandidates = presenceStore !== null;
  const fetchCandidateRows = async (
    limit: number,
    scan?: { statusOnlineOnly?: boolean; afterServerId?: string },
  ) => (
    delegatedActorUserId
      ? [...(await listActorOperableMachineAccess(db, delegatedActorUserId, nowMs, limit, options?.sourceServerId, {
          includeLeaseCandidates,
          statusOnlineOnly: scan?.statusOnlineOnly,
          afterServerId: scan?.afterServerId,
        })).values()]
      : options?.hostCliPolicy?.enabled
        ? await listHostCliControlledMachines(db, options.hostCliPolicy, limit, nowMs, {
            includeLeaseCandidates,
            statusOnlineOnly: scan?.statusOnlineOnly,
            afterServerId: scan?.afterServerId,
          })
        : await listAccessibleControlledMachines(db, userId, nowMs, limit, false, {
            ...(options?.sourceServerId ? { excludePrivateOnSourceServerId: options.sourceServerId } : {}),
            includeLeaseCandidates,
            statusOnlineOnly: scan?.statusOnlineOnly,
            afterServerId: scan?.afterServerId,
          })
  );
  const isStaleOnlineCandidate = (r: { status?: string | null; last_heartbeat_at?: number | null }) =>
    r.status === MACHINE_PRESENCE_STATUS.ONLINE
    && (typeof r.last_heartbeat_at !== 'number' || !Number.isFinite(r.last_heartbeat_at) || nowMs - r.last_heartbeat_at >= MACHINE_PRESENCE_STALENESS_MS);

  const initialLimit = maxItems + 1;
  const initialBatch = await fetchCandidateRows(initialLimit);
  // The bound is on the authenticated actual actor's fleet, not the source owner's.
  const overLimit = initialBatch.length > maxItems;
  const presenceById = new Map<string, EffectivePresenceResult>();

  const populatePresence = async (candidates: typeof initialBatch) => {
    const missing = candidates.filter((r) => !presenceById.has(r.id));
    if (missing.length === 0) return;
    const resolved = await resolveEffectivePresenceBatch(
      missing.map((r) => ({
        serverId: r.id,
        dbNodeId: r.node_id,
        dbStatus: r.status,
        dbLastHeartbeatAt: r.last_heartbeat_at,
      })),
      nowMs,
      MACHINE_PRESENCE_STALENESS_MS,
      presenceStore,
    );
    for (const [id, result] of resolved) {
      presenceById.set(id, result);
    }
  };

  let page: typeof initialBatch;
  if (includeLeaseCandidates) {
    // Always sort by effective online presence when a PresenceRouteStore is active
    // (even when rows.length <= maxItems). When overLimit and the initial boundary
    // row is still a DB-online stale/null candidate, scan remaining s.status='online'
    // rows by immutable primary-key cursor (`s.id > afterServerId ORDER BY s.id`) so
    // concurrent status/heartbeat mutations can never skip a stable online node.
    const seenIds = new Set<string>();
    const compareNullableName = (a: string | null | undefined, b: string | null | undefined): number => {
      if (a == null && b == null) return 0;
      if (a == null) return 1;
      if (b == null) return -1;
      return a.localeCompare(b);
    };
    const sortByEffectivePresence = (items: typeof initialBatch) => items.sort((a, b) => (
      (presenceById.get(a.id)?.online ? 0 : 1) - (presenceById.get(b.id)?.online ? 0 : 1)
      || compareNullableName(a.display_name, b.display_name)
      || a.id.localeCompare(b.id)
    ));

    let best: typeof initialBatch = [];
    let onlineCount = 0;
    const mergeBatch = async (batch: typeof initialBatch) => {
      const freshRows = batch.filter((r) => {
        if (seenIds.has(r.id)) return false;
        seenIds.add(r.id);
        return true;
      });
      await populatePresence(freshRows);
      for (const r of freshRows) {
        if (presenceById.get(r.id)?.online) onlineCount += 1;
      }
      best.push(...freshRows);
      sortByEffectivePresence(best);
      if (best.length > maxItems) {
        best = best.slice(0, maxItems);
      }
    };

    await mergeBatch(initialBatch);
    const initialLastRow = initialBatch[initialBatch.length - 1];
    if (overLimit && onlineCount < maxItems && initialLastRow !== undefined && isStaleOnlineCandidate(initialLastRow)) {
      const pageBatchSize = Math.max(maxItems, 1);
      let afterServerId: string | undefined;
      while (onlineCount < maxItems) {
        const batch = await fetchCandidateRows(pageBatchSize, {
          statusOnlineOnly: true,
          afterServerId,
        });
        if (batch.length === 0) break;
        await mergeBatch(batch);
        const nextCursor = batch[batch.length - 1]!.id;
        if (batch.length < pageBatchSize || nextCursor === afterServerId) break;
        afterServerId = nextCursor;
      }
    }
    page = best;
  } else {
    page = initialBatch.slice(0, maxItems);
    await populatePresence(page);
  }
  const availabilityByPlatformKey = new Map<string, ControlledNodeResolvedUpgradeArtifactAvailability>();
  const resolveEffectiveDaemonVersion = (rowId: string, dbVersion: string | null | undefined): string | null | undefined => {
    const liveBridge = WsBridge.find(rowId);
    if (liveBridge?.isDaemonConnected?.()) {
      return liveBridge.getDaemonVersion?.() ?? null;
    }
    return dbVersion;
  };
  const platformCacheKeyForRow = (r: (typeof page)[number]): string => {
    const osKey = typeof r.os === 'string' ? r.os.trim().toLowerCase() : '';
    const archKey = typeof r.arch === 'string' ? r.arch.trim().toLowerCase() : '';
    const abiKey = typeof r.abi_profile === 'string' ? r.abi_profile.trim().toLowerCase() : '';
    const transition = evaluateWindowsControlledNodeTransition({
      nodeRole: NODE_ROLE.CONTROLLED,
      os: r.os ?? null,
      daemonVersion: resolveEffectiveDaemonVersion(r.id, r.daemon_version),
    });
    return `${osKey}|${archKey}|${abiKey}|${transition.required ? 'win-transition' : 'standard'}`;
  };
  if (process.env.IMCODES_NODE_EXE_DIR?.trim() || hasWindowsControlledNodeTransitionConfig()) {
    const uniquePlatforms = new Map<string, {
      os: string | null;
      arch: string | null;
      abiProfile: unknown;
      nodeRole: string;
      daemonVersion: string | null | undefined;
    }>();
    for (const r of page) {
      const key = platformCacheKeyForRow(r);
      if (!uniquePlatforms.has(key)) {
        uniquePlatforms.set(key, {
          os: r.os ?? null,
          arch: r.arch ?? null,
          abiProfile: r.abi_profile,
          nodeRole: NODE_ROLE.CONTROLLED,
          daemonVersion: resolveEffectiveDaemonVersion(r.id, r.daemon_version),
        });
      }
    }
    await Promise.all([...uniquePlatforms.entries()].map(async ([key, target]) => {
      const availability = await resolveControlledNodeUpgradeArtifactAvailability(target);
      availabilityByPlatformKey.set(key, availability);
    }));
  }
  const machines = page.map((r) => {
    if (!isControlledNodeId(r.node_id)) {
      throw new Error(`controlled_node_missing_canonical_node_id:${r.id}`);
    }
    const effectivePresence = presenceById.get(r.id);
    const online = effectivePresence?.online ?? false;
    const effectiveLastHeartbeatAt = effectivePresence?.lastHeartbeatAt ?? r.last_heartbeat_at;
    const onlineSinceMs = online ? r.last_online_at ?? effectiveLastHeartbeatAt : undefined;
    const lastOfflineAtMs = online
      ? r.last_offline_at
      : r.status === 'online'
        ? effectiveLastHeartbeatAt ?? r.last_offline_at
        : r.last_offline_at ?? effectiveLastHeartbeatAt;
    const capabilities = validateControlledNodeCapabilities(r.controlled_capabilities);
    // Only a parseable release is echoed back: the string arrives from the node
    // itself, so this keeps arbitrary reported text out of every consumer.
    const rawEffectiveVersion = resolveEffectiveDaemonVersion(r.id, r.daemon_version);
    const daemonVersion = typeof rawEffectiveVersion === 'string'
      && parseImcodesVersion(rawEffectiveVersion) !== null
      ? rawEffectiveVersion.trim()
      : null;
    const bridge = WsBridge.find(r.id);
    const liveUpgrade = bridge?.getControlledNodeUpgradeStatus();
    const liveWorkerRefresh = bridge?.getControlledNodeWorkerRefreshStatus();
    const persistedWorkerRefreshPhase = r.controlled_worker_refresh_phase;
    const workerRefreshPhase = persistedWorkerRefreshPhase
      && Object.values(CONTROLLED_NODE_WORKER_REFRESH_PHASE).includes(
        persistedWorkerRefreshPhase as ControlledNodeWorkerRefreshPhase,
      )
      ? persistedWorkerRefreshPhase as ControlledNodeWorkerRefreshPhase
      : null;
    const persistedWorkerRefresh = r.controlled_worker_refresh_attempt_id
      && workerRefreshPhase
      && typeof r.controlled_worker_refresh_recorded_at === 'number'
      ? {
        type: 'controlled_node.worker_refresh_status' as const,
        attemptId: r.controlled_worker_refresh_attempt_id,
        phase: workerRefreshPhase,
        ...(r.controlled_worker_refresh_installed_version ? { installedVersion: r.controlled_worker_refresh_installed_version } : {}),
        ...(r.controlled_worker_refresh_target_version ? { targetVersion: r.controlled_worker_refresh_target_version } : {}),
        ...(r.controlled_worker_refresh_artifact_sha256 ? { artifactSha256: r.controlled_worker_refresh_artifact_sha256 } : {}),
        ...(r.controlled_worker_refresh_reason ? { reason: r.controlled_worker_refresh_reason } : {}),
        recordedAt: r.controlled_worker_refresh_recorded_at,
      }
      : undefined;
    const workerRefresh = pickLatestControlledNodeWorkerRefresh(persistedWorkerRefresh, liveWorkerRefresh);
    const platformKey = platformCacheKeyForRow(r);
    const platformAvailability = availabilityByPlatformKey.get(platformKey);
    const artifactAvailable = platformAvailability?.available ?? true;
    const persistedUpgradeStatus = Object.values(CONTROLLED_NODE_UPGRADE_STATUS)
      .includes(r.controlled_upgrade_status as ControlledNodeUpgradeStatus)
      ? r.controlled_upgrade_status as ControlledNodeUpgradeStatus
      : null;
    const offlineUpgradingExpired = !online
      && persistedUpgradeStatus === CONTROLLED_NODE_UPGRADE_STATUS.UPGRADING
      && !isWithinControlledNodeReconnectWindow(effectiveLastHeartbeatAt, nowMs);
    const upgrade = !artifactAvailable
      ? null
      : persistedUpgradeStatus && !offlineUpgradingExpired
        ? {
          status: persistedUpgradeStatus,
          ...(r.controlled_upgrade_target_version ? { targetVersion: r.controlled_upgrade_target_version } : {}),
          ...(r.controlled_upgrade_reason ? { reason: r.controlled_upgrade_reason } : {}),
        }
        : liveUpgrade && (!offlineUpgradingExpired || (
          liveUpgrade.status !== CONTROLLED_NODE_UPGRADE_STATUS.UPGRADING
          && liveUpgrade.status !== CONTROLLED_NODE_UPGRADE_STATUS.CURRENT
        ))
          ? liveUpgrade
          : null;
    const canExecute = evaluateMachineAction({
      accessRole: r.access_role,
      accessSource: r.access_source,
      execGranted: r.exec_granted === true,
      execEnabled: r.exec_enabled === true,
      participantTurn: Boolean(delegatedActorUserId),
    }, MACHINE_ACTION.EXEC).allowed;
    const remark = sanitizeServerRemarkForRead(r.remark);
    return {
      serverId: r.id,
      nodeId: r.node_id,
      name: r.display_name ?? r.node_id,
      refName: r.ref_name ?? '',
      displayName: r.display_name ?? r.node_id,
      ...(remark ? { remark } : {}),
      online,
      nodeRole: NODE_ROLE.CONTROLLED,
      // Actor-facing execute state must match the relay gate: owner and any
      // effective participant (direct share or machine group) follow exec_enabled; viewers are false.
      execEnabled: canExecute,
      accessRole: r.access_role,
      // Operating vs executing: the browser is told whether THIS actor may run commands / move files on the device (an owner, or an
      // effective participant from direct share or machine group), where the access comes from, and whether the DB flag is set.
      canExecute,
      execGranted: r.exec_granted === true,
      ...(r.can_rename === true && r.access_role !== 'owner' ? { canRename: true } : {}),
      ...(r.access_source ? { accessSource: r.access_source } : {}),
      ...(typeof r.remote_desktop_host_id === 'string' && r.remote_desktop_host_id
        ? { remoteDesktopHostId: r.remote_desktop_host_id }
        : {}),
      // Every group this machine is in, so the owner can see and change them
      // without a round trip per machine. Omitted when it is in none, so "no
      // groups" and "an empty group list" stay the same absent value.
      ...(Array.isArray(r.team_ids) && r.team_ids.length > 0
        ? {
          teamIds: r.team_ids,
          ...(Array.isArray(r.team_names) && r.team_names.length === r.team_ids.length
            ? { teamNames: r.team_names }
            : {}),
        }
        : {}),
      ...(capabilities.ok && capabilities.value.length > 0 ? { capabilities: capabilities.value } : {}),
      ...(options?.includeExternalMcp === true
        && online
        && canExecute
        && typeof r.external_mcp_catalog_owner === 'string'
        && r.external_mcp_catalog_owner.length > 0
        && r.external_mcp_catalog != null
        ? (() => {
            const externalMcpGroups = summarizeExternalMcpGroupsForMachine(r.external_mcp_catalog);
            return externalMcpGroups.length > 0 ? { externalMcpGroups } : {};
          })()
        : {}),
      ...(canonicalMachineOs(r.os) ? { os: canonicalMachineOs(r.os) } : {}),
      ...(typeof effectiveLastHeartbeatAt === 'number' ? { lastSeenMs: effectiveLastHeartbeatAt } : {}),
      ...(typeof r.created_at === 'number' && Number.isFinite(r.created_at) ? { boundAtMs: r.created_at } : {}),
      ...(typeof onlineSinceMs === 'number' && Number.isFinite(onlineSinceMs) ? { onlineSinceMs } : {}),
      ...(typeof lastOfflineAtMs === 'number' && Number.isFinite(lastOfflineAtMs) ? { lastOfflineAtMs } : {}),
      ...(daemonVersion ? { daemonVersion } : {}),
      // The comparison stays here: only the Server knows its release target,
      // and a browser must not have to guess what "current" means.
      ...(artifactAvailable && (() => {
        const targetVersion = platformAvailability?.targetVersion ?? process.env.APP_VERSION;
        const transitionRequired = evaluateWindowsControlledNodeTransition({
          nodeRole: NODE_ROLE.CONTROLLED,
          os: r.os ?? null,
          daemonVersion: rawEffectiveVersion,
        }).required;
        const isBridgedMigration = Boolean(
          platformAvailability?.bridgedToEdge
          && normalizeControlledNodeAbiProfile(r.abi_profile) !== CONTROLLED_NODE_ABI_EDGE,
        );
        return transitionRequired
          || isImcodesVersionOutdated(daemonVersion, targetVersion)
          || (isBridgedMigration && Boolean(daemonVersion && targetVersion && compareImcodesVersions(daemonVersion, targetVersion) === 0));
      })()
        ? { updateAvailable: true }
        : {}),
      // Upgrade lifecycle is process-local to the authenticated WS bridge. It
      // is additive and bounded; absence means this API pod has not observed a
      // live socket yet, while the version mismatch remains authoritative.
      ...(upgrade ? {
        upgradeStatus: upgrade.status,
        ...(upgrade.targetVersion ? { upgradeTargetVersion: upgrade.targetVersion } : {}),
        ...(upgrade.reason ? { upgradeReason: upgrade.reason } : {}),
      } : {}),
      ...(workerRefresh ? { workerRefresh } : {}),
      // Presence of a stored sign-in secret, never the secret itself.
      ...(r.auto_unlock_configured === true ? { autoUnlockConfigured: true } : {}),
      // Same machine as that daemon: the browser keeps one remote-control entry
      // instead of two that would fight over one desktop.
      ...(typeof r.host_server_id === 'string' && r.host_server_id
        ? { hostServerId: r.host_server_id }
        : {}),
    };
  });
  return { machines, overLimit };
}

// GET /api/machines — owned + actively shared controlled machines with DB-backed presence.
machinesRoutes.get('/', requireAuth({ allowBindOnlyKey: true }), async (c) => {
  let userId = c.get('userId' as never) as string;
  let delegatedActorUserId: string | undefined;
  let sourceServerId: string | undefined;
  const now = Date.now();
  // Browser discovery is also the bounded, resumable provisioning seam for an
  // Owner whose remote-desktop node predates canonical host identity. This is
  // idempotent and owner-scoped; strict daemon clients neither need nor receive
  // the additive identity field.
  const authenticatedDaemon = c.get('nodeRole') === NODE_ROLE.FULL
    && typeof c.get('authServerId') === 'string';
  let hostCliPolicy: HostCliControlPolicy | undefined;
  if (authenticatedDaemon) {
    sourceServerId = c.get('authServerId') as string;
    const operationalResolution = await resolveMachineOperationalUserWithReason(c.env.DB, {
      token: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
      signingKey: c.env.JWT_SIGNING_KEY,
      authenticatedSourceServerId: sourceServerId,
      sourceOwnerUserId: userId,
      now,
    });
    if (!operationalResolution.ok) {
      if (operationalResolution.invalidReason === 'turn_authority_invalidated') {
        c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      }
      return c.json(
        operationalResolution.invalidReason === 'turn_authority_invalidated'
          ? { error: 'forbidden', reason: TURN_AUTHORITY_INVALIDATED_REASON }
          : { error: 'forbidden', reason: PERMISSION_DENIED_REASON },
        403,
      );
    }
    const operational = operationalResolution.user;
    hostCliPolicy = await resolveHostCliControlPolicy(c.env.DB, {
      sourceServerId,
      sourceOwnerUserId: operational.userId,
      authorityKind: operational.authorityKind,
      now,
    });
    if (
      operational.authorityKind === 'absent'
      && !hostCliPolicy.enabled
      && await isSharedOrContributedServer(c.env.DB, sourceServerId, now)
    ) {
      return c.json({ error: 'forbidden', reason: 'shared_host_daemon_authority_required' }, 403);
    }
    userId = operational.userId;
    delegatedActorUserId = operational.delegatedActorUserId;
  }
  const accountMaxItems = await resolveEnterpriseAccountMachineListLimit(c.env.DB, {
    userId: delegatedActorUserId ?? userId,
    defaultMaxItems: resolveMachineListMaxItems(),
  });
  // Older daemons omit ?maxItems= and strictly reject lists over default 200;
  // cap daemon responses to min(accountMaxItems, clientDeclaredMaxItems).
  const maxItems = authenticatedDaemon
    ? Math.min(
        accountMaxItems,
        resolveMachineListMaxItems({
          [MACHINE_LIST_MAX_ITEMS_ENV]: c.req.query(MACHINE_LIST_MAX_ITEMS_QUERY),
        }),
      )
    : accountMaxItems;
  if (!authenticatedDaemon) {
    await backfillCanonicalHosts({
      db: c.env.DB,
      ownerUserId: userId,
      limit: maxItems,
      now,
    });
  }
  const includeCapabilities = authenticatedDaemon
    && c.req.query(MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY) === MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE;
  const includeExternalMcp = c.req.query(MACHINE_LIST_INCLUDE_EXTERNAL_MCP_QUERY) === MACHINE_LIST_INCLUDE_EXTERNAL_MCP_VALUE;
  const { machines, overLimit } = await listControlledMachines(
    c.env.DB,
    userId,
    now,
    delegatedActorUserId,
    authenticatedDaemon
      ? { sourceServerId, hostCliPolicy, maxItems, includeExternalMcp }
      : { maxItems, includeExternalMcp },
  );
  // Never fail-closed with HTTP 413 when an account exceeds maxItems: always
  // return HTTP 200 with the online-prioritized slice. Only non-daemon (UI)
  // callers receive truncation metadata so strict daemon envelopes stay { machines }.
  const responseMachines = authenticatedDaemon
    ? machines.map((machine) => pickDaemonMachineListItem(machine, { includeCapabilities, includeExternalMcp }))
    : machines;
  if (overLimit && !authenticatedDaemon) {
    return c.json({ machines: responseMachines, truncated: true, maxItems });
  }
  return c.json({ machines: responseMachines });
});

// POST /api/machines/:serverId/display-name — operator-controlled render name.
// A deprecated legacy `ref_name` remains immutable so historical markers stay valid.
machinesRoutes.post('/:serverId/display-name', requireAuth(), async (c) => {
  const auth = await requireOwnerDaemonOrInteractiveUser(c);
  if (!auth.ok) return auth.response;
  const userId = auth.caller.actorUserId;
  const serverId = c.req.param('serverId') ?? '';
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ displayName: z.string() }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  const displayName = normalizeMachineDisplayName(parsed.data.displayName);
  if (!displayName) return c.json({ error: MACHINE_REASONS.INVALID_DISPLAY_NAME }, 400);
  const now = Date.now();
  // The label only: the owner and a group owner/admin (see ControlledMachineManagementScope).
  const access = await resolveControlledMachineManagementAccess(c.env.DB, userId, serverId, now, 'rename');
  if (!access) return c.json({ error: 'not_found' }, 404);
  const scope = await enforceDaemonTargetScope(c.env.DB, auth.caller, serverId, {
    targetOwnerUserId: access.user_id,
    now,
  });
  if (scope.denied) return scope.denied;

  const row = await c.env.DB.queryOne<{ previous_name: string | null }>(
    `UPDATE servers SET display_name = $2
       FROM (SELECT display_name AS previous_name FROM servers WHERE id = $1) prev
      WHERE servers.id = $1 AND servers.node_role = $3 AND servers.revoked_at IS NULL
      RETURNING prev.previous_name`,
    [serverId, displayName, NODE_ROLE.CONTROLLED],
  );
  if (!row) return c.json({ error: 'not_found' }, 404);
  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  logAudit({
    userId,
    action: 'machine.rename',
    ip,
    details: { serverId, from: row.previous_name, to: displayName },
  }, c.env.DB).catch(() => {});
  return c.json({ ok: true, displayName });
});

// POST /api/machines/:serverId/remark — operator-controlled short remark subtitle (<= 20 codepoints, nullable).
machinesRoutes.post('/:serverId/remark', requireAuth(), async (c) => {
  const auth = await requireOwnerDaemonOrInteractiveUser(c);
  if (!auth.ok) return auth.response;
  const userId = auth.caller.actorUserId;
  const serverId = c.req.param('serverId') ?? '';
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('remark' in body)) {
    return c.json({ error: 'invalid_body' }, 400);
  }
  const normalized = normalizeServerRemarkInput((body as { remark?: unknown }).remark);
  if (!normalized.ok) {
    return c.json({ error: normalized.error }, 400);
  }
  const now = Date.now();
  // Same label-management scope as display-name: owner and machine-group owner/admin.
  const access = await resolveControlledMachineManagementAccess(c.env.DB, userId, serverId, now, 'rename');
  if (!access) return c.json({ error: 'not_found' }, 404);
  const scope = await enforceDaemonTargetScope(c.env.DB, auth.caller, serverId, {
    targetOwnerUserId: access.user_id,
    now,
  });
  if (scope.denied) return scope.denied;

  const row = await c.env.DB.queryOne<{ previous_remark: string | null }>(
    `UPDATE servers SET remark = $2
       FROM (SELECT remark AS previous_remark FROM servers WHERE id = $1) prev
      WHERE servers.id = $1 AND servers.node_role = $3 AND servers.revoked_at IS NULL
      RETURNING prev.previous_remark`,
    [serverId, normalized.remark, NODE_ROLE.CONTROLLED],
  );
  if (!row) return c.json({ error: 'not_found' }, 404);
  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  logAudit({
    userId,
    action: 'machine.remark.update',
    ip,
    details: { serverId, from: row.previous_remark, to: normalized.remark },
  }, c.env.DB).catch(() => {});
  return c.json({ ok: true, remark: normalized.remark });
});

// POST /api/machines/:serverId/upgrade — explicit retry for a controlled node.
// Automatic convergence is server-owned; this route is the bounded manual
// escape hatch after a terminal install failure or a deferred safety gate.
machinesRoutes.post('/:serverId/upgrade', requireAuth({ allowBindOnlyKey: true }), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId') ?? '';
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const access = await resolveControlledMachineManagementAccess(c.env.DB, userId, serverId, Date.now());
  if (!access) return c.json({ error: 'not_found' }, 404);
  const row = await c.env.DB.queryOne<{
    node_role: string;
    revoked_at: number | null;
    os: string | null;
    arch: string | null;
    abi_profile: unknown;
    daemon_version: string | null;
    status?: string | null;
    last_heartbeat_at?: number | null;
    controlled_transition_auth_generation?: string | null;
  }>(
    `SELECT node_role, revoked_at, os, arch, abi_profile, daemon_version,
            status, last_heartbeat_at, controlled_transition_auth_generation
       FROM servers WHERE id = $1`,
    [serverId],
  );
  if (!row || row.revoked_at !== null || row.node_role !== NODE_ROLE.CONTROLLED) {
    return c.json({ error: 'not_found' }, 404);
  }
  const existingBridge = WsBridge.find(serverId);
  const versionAuthority = resolveControlledNodeTransitionVersionAuthority({
    liveBridge: existingBridge,
    dbRow: row,
  });
  if (versionAuthority.kind === 'retry_unavailable') {
    if (!existingBridge?.isDaemonConnected()) {
      daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    }
    c.header('Retry-After', '5');
    return c.json({ error: versionAuthority.reason }, 503);
  }
  const availability = await resolveControlledNodeUpgradeArtifactAvailability({
    os: row.os,
    arch: row.arch,
    abiProfile: row.abi_profile,
    nodeRole: row.node_role,
    daemonVersion: versionAuthority.daemonVersion,
  });
  existingBridge?.syncControlledNodeArtifactAvailability(availability);
  if (!availability.available) {
    return c.json({ error: availability.reason ?? 'executable_not_built' }, 409);
  }
  const bridge = WsBridge.get(serverId);
  const result = bridge.requestDaemonUpgrade({
    targetVersion: availability.targetVersion ?? process.env.APP_VERSION,
    source: DAEMON_UPGRADE_SOURCE.MANUAL,
  });
  if (result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_OFFLINE || !bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
  }
  if (!result.ok) {
    return c.json({ error: result.reason ?? 'upgrade_request_failed', deliveryStatus: result.deliveryStatus }, 400);
  }
  const persistedStatus = result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.SENT
    ? CONTROLLED_NODE_UPGRADE_STATUS.UPGRADING
    : result.deliveryStatus === DAEMON_UPGRADE_DELIVERY_STATUS.BACKOFF
      ? CONTROLLED_NODE_UPGRADE_STATUS.FAILED
      : CONTROLLED_NODE_UPGRADE_STATUS.DEFERRED;
  await c.env.DB.execute(
    `UPDATE servers
        SET controlled_upgrade_status = $1,
            controlled_upgrade_target_version = $2,
            controlled_upgrade_reason = $3
      WHERE id = $4 AND node_role = $5 AND revoked_at IS NULL`,
    [persistedStatus, result.targetVersion ?? process.env.APP_VERSION ?? null, result.reason ?? null, serverId, NODE_ROLE.CONTROLLED],
  );
  return c.json({
    ok: true,
    upgradeId: result.upgradeId,
    targetVersion: result.targetVersion,
    deliveryStatus: result.deliveryStatus,
    ...(result.nextAttemptAt ? { nextAttemptAt: result.nextAttemptAt } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  });
});

// POST /api/machines/desk-binding?serverId=... — owner binds this machine to
// one Desk.
//
// Deliberately NOT under the `/:serverId/` device-action namespace. Upstream's
// authority contract defines every route there as a device capability that must
// admit through resolveControlledMachineOperatorAccess with no owner predicate,
// and that is right for acting ON a device. Binding is not such an action: it
// chooses the authorization domain that decides who counts as a Participant at
// all, so delegating it to a Participant would let a grantee re-point the
// machine at a Desk they control. Keeping it outside that namespace states the
// distinction instead of carving an exception into the contract, and matches
// the repository convention of `?serverId=` for new routes.
//
// This is the only way a machine joins or leaves a group, and it is deliberately
// explicit. Nothing infers a group from the owner's memberships: a "obvious
// default" would silently decide who can reach the machine. Every ambiguous or
// unauthorized shape below fails closed and changes no membership.
machinesRoutes.post('/desk-binding', requireAuth(), async (c) => {
  const auth = await requireOwnerDaemonOrInteractiveUser(c);
  if (!auth.ok) return auth.response;
  const userId = auth.caller.actorUserId;
  const serverId = c.req.query('serverId')?.trim();
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const body = await c.req.json().catch(() => null);
  // One group at a time, joined or left explicitly. A machine can be in several
  // groups, so there is no "the" group to set: `{ teamId, member: false }` takes
  // it out of that one and leaves the rest alone. Both keys are required --
  // changing who can reach a machine is not something a malformed body should
  // be able to do by omission.
  const parsed = z.object({
    teamId: z.string().trim().min(1),
    member: z.boolean(),
  }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body', reason: 'desk_required' }, 400);
  const { teamId, member } = parsed.data;
  const scope = await enforceDaemonTargetScope(c.env.DB, auth.caller, serverId, {
    deskTeamId: teamId,
    now: Date.now(),
  });
  if (scope.denied) return scope.denied;

  const plugin = getLoadedEnterpriseServerPlugin();
  try {
    await mutateAndRevalidateMachineGroupAccess(c.env.DB, { serverId }, async (tx) => {
      // Ensure epoch row lock is acquired even when running without the distributed invalidation runtime.
      await acquireMachineGroupShareBoundaryLockTx(tx, 'update');
      await assertEnterpriseSchemaGuardInTx(tx, plugin);

      // Only the machine's own owner may file it, and only while it is live.
      const machine = await tx.queryOne<{ id: string; user_id: string }>(
        `SELECT id, user_id FROM servers
          WHERE id = $1 AND user_id = $2 AND node_role = $3 AND revoked_at IS NULL
          FOR UPDATE`,
        [serverId, userId, NODE_ROLE.CONTROLLED],
      );
      if (!machine) {
        throw new DeskBindingRouteAbortError(404, 'not_found');
      }

      // Putting a machine INTO a group requires managing that group. Taking it out
      // requires nothing beyond owning the machine, which is checked above --
      // otherwise an owner removed from the group could never get their own machine
      // back out of it.
      if (member) {
        const membership = await tx.queryOne<{ role: string }>(
          `SELECT tm.role FROM team_members tm
             JOIN teams t ON t.id = tm.team_id
            WHERE tm.team_id = $1 AND tm.user_id = $2 AND tm.role IN ('owner', 'admin')`,
          [teamId, userId],
        );
        if (!membership) {
          throw new DeskBindingRouteAbortError(403, 'forbidden', 'desk_membership_required');
        }
      }

      let teamEnterpriseId: string | null = null;
      const colRow = await tx.queryOne<{ exists?: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'teams' AND column_name = 'enterprise_id') AS exists",
      );
      if (colRow?.exists) {
        const teamRow = await tx.queryOne<{ enterprise_id?: string | null }>(
          'SELECT enterprise_id FROM teams WHERE id = $1',
          [teamId],
        );
        teamEnterpriseId = teamRow?.enterprise_id ?? null;
      }
      if (plugin?.applyMachineDeskBindingInTx) {
        const decision = await plugin.applyMachineDeskBindingInTx(tx, {
          teamId,
          serverId,
          actorUserId: userId,
          machineOwnerUserId: machine.user_id,
          teamEnterpriseId,
          member,
        });
        if (!decision.allowed) {
          throw new DeskBindingRouteAbortError(decision.status, decision.error);
        }
      }
      return member
        ? tx.execute(`INSERT INTO machine_groups (server_id, team_id, added_at) VALUES ($1, $2, $3)
       ON CONFLICT (server_id, team_id) DO NOTHING`, [serverId, teamId, Date.now()])
        : tx.execute('DELETE FROM machine_groups WHERE server_id = $1 AND team_id = $2', [serverId, teamId]);
    });
  } catch (err) {
    const guardErr = isEnterpriseSchemaGuardHttpError(err);
    if (guardErr) {
      return c.json({ error: guardErr.code }, guardErr.status);
    }
    if (err instanceof DeskBindingRouteAbortError) {
      return c.json(err.reason ? { error: err.code, reason: err.reason } : { error: err.code }, err.status);
    }
    throw err;
  }

  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  logAudit({
    userId,
    action: member ? 'machine.group_add' : 'machine.group_remove',
    ip,
    details: { serverId, teamId },
  }, c.env.DB).catch(() => {});
  const linkedRow = await c.env.DB.queryOne<{ host_server_id: string | null }>(
    'SELECT host_server_id FROM servers WHERE id = $1',
    [serverId],
  ).catch(() => null);
  const linkedChildren = await c.env.DB.query<{ id: string }>(
    'SELECT id FROM servers WHERE host_server_id = $1',
    [serverId],
  ).catch(() => []);
  const affectedServerIds = [
    serverId,
    ...(linkedRow?.host_server_id ? [linkedRow.host_server_id] : []),
    ...linkedChildren.map((r) => r.id),
  ];
  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    serverIds: affectedServerIds,
    teamId,
    reason: 'machine_group',
  });
  await import('./server.js')
    .then(({ syncServerCliControlPolicyLive }) => syncServerCliControlPolicyLive(c.env.DB, serverId))
    .catch(() => {});
  return c.json({ ok: true, teamId, member });
});

// POST /api/machines/host-link?serverId=... — owner declares which daemon this
// controlled node shares a computer with (`{ hostServerId }`), or clears it
// (`{ hostServerId: null }`).
//
// The same link enrollment records when a node is installed from a daemon's own
// remote-desktop button, for nodes that were installed some other way: that
// daemon's button then opens this node instead of offering an install. Like
// desk-binding, it chooses a relationship rather than acting on the device, so
// it lives outside the `/:serverId/` operator namespace and admits only the
// owner of both rows.
machinesRoutes.post(MACHINE_HOST_LINK_ROUTE, requireAuth({ allowBindOnlyKey: true }), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.query('serverId')?.trim();
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const body = await c.req.json().catch(() => null);
  // Required, not optional: clearing a link is `null`, never an omitted key.
  const parsed = z.object({
    hostServerId: z.string().trim().min(1).max(128).nullable(),
  }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  const { hostServerId } = parsed.data;

  const node = await c.env.DB.queryOne<{ id: string; host_server_id: string | null }>(
    `SELECT id, host_server_id FROM servers
      WHERE id = $1 AND user_id = $2 AND node_role = $3 AND revoked_at IS NULL`,
    [serverId, userId, NODE_ROLE.CONTROLLED],
  );
  if (!node) return c.json({ error: 'not_found' }, 404);

  if (hostServerId !== null) {
    // Same rule enrollment applies to its hostServerId: a live daemon of this
    // same user, never a controlled node and never someone else's machine.
    if (!await isOwnedHostDaemon(c.env.DB, userId, hostServerId)) {
      return c.json({ error: MACHINE_HOST_LINK_ERROR.INVALID_HOST_SERVER }, 403);
    }
    if (await hostIdentitiesConflict(c.env.DB, serverId, hostServerId)) {
      return c.json({ error: MACHINE_HOST_LINK_ERROR.HOST_CONFLICT }, 409);
    }
  }

  await setControlledNodeHost(c.env.DB, { userId, nodeServerId: serverId, hostServerId });

  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  logAudit({
    userId,
    action: hostServerId !== null ? MACHINE_HOST_LINK_AUDIT.LINK : MACHINE_HOST_LINK_AUDIT.UNLINK,
    ip,
    details: { serverId, hostServerId, previousHostServerId: node.host_server_id },
  }, c.env.DB).catch(() => {});
  return c.json({ ok: true, hostServerId });
});

// POST /api/machines/:serverId/revoke — operator kill-switch (10.3).
machinesRoutes.post('/:serverId/revoke', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId');
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const now = Date.now();
  const access = await resolveControlledMachineManagementAccess(c.env.DB, userId, serverId, now);
  if (!access) return c.json({ error: 'not_found' }, 404);
  const row = await c.env.DB.queryOne<{ id: string; host_server_id?: string | null }>(
    `UPDATE servers SET revoked_at = $2
      WHERE id = $1 AND node_role = $3 AND revoked_at IS NULL
      RETURNING id, host_server_id`,
    [serverId, now, NODE_ROLE.CONTROLLED],
  );
  if (!row) return c.json({ error: 'not_found' }, 404);
  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    serverIds: [row.id, ...(row.host_server_id ? [row.host_server_id] : [])],
    reason: 'machine_revoked',
  });
  await daemonPodRebalancer.stopMachineExecution(c.env.DB, [row.id], true);
  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  logAudit({ userId, action: 'machine.revoke', ip, details: { serverId } }, c.env.DB).catch(() => {});
  return c.json({ ok: true });
});

// POST /api/machines/:serverId/exec-enabled — the OWNER's exec switch (D-E exec gate) for one device.
//
// Owner-only (resolveControlledMachineManagementAccess default scope): the switch that lets commands run as SYSTEM/root is the device
// owner's alone. A participant could otherwise re-enable exec the owner had turned off.
machinesRoutes.post('/:serverId/exec-enabled', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId');
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ enabled: z.boolean() }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
  const access = await resolveControlledMachineManagementAccess(c.env.DB, userId, serverId, Date.now());
  if (!access) return c.json({ error: 'not_found' }, 404);
  // Capture the prior value so the audit records from → to (enabling exec is a
  // high-privilege action that gates SYSTEM/root RCE and MUST be attributable).
  const row = await c.env.DB.queryOne<{ was: boolean }>(
    `UPDATE servers SET exec_enabled = $2
       FROM (SELECT exec_enabled AS was FROM servers WHERE id = $1) prev
      WHERE servers.id = $1 AND servers.node_role = $3 AND servers.revoked_at IS NULL
      RETURNING prev.was`,
    [serverId, parsed.data.enabled, NODE_ROLE.CONTROLLED],
  );
  if (!row) return c.json({ error: 'not_found' }, 404);
  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    serverId,
    reason: 'exec_enabled',
  });
  if (!parsed.data.enabled) await daemonPodRebalancer.stopMachineExecution(c.env.DB, [serverId]);
  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  logAudit({
    userId,
    action: 'machine.exec_enabled',
    ip,
    details: { serverId, from: row.was === true, to: parsed.data.enabled },
  }, c.env.DB).catch(() => {});
  return c.json({ ok: true, execEnabled: parsed.data.enabled });
});

// POST /api/machines/exec-enabled — the owner's KILL SWITCH for every device they own, at once. It can only turn execution OFF: turning
// everything on at once is not a convenience worth having.
machinesRoutes.post('/exec-enabled', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({ enabled: z.literal(false) }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body', reason: 'only_disable_is_allowed' }, 400);
  const switched = await c.env.DB.query<{ id: string }>(
    `UPDATE servers SET exec_enabled = false
      WHERE user_id = $1 AND node_role = $2 AND revoked_at IS NULL AND exec_enabled = true
      RETURNING id`,
    [userId, NODE_ROLE.CONTROLLED],
  );
  const switchedIds = switched.map((device) => device.id);
  await invalidateMachineAdmissionCacheAndNotify(c.env.DB, {
    userId,
    ...(switchedIds.length > 0 ? { serverIds: switchedIds } : {}),
    reason: 'exec_disabled_all',
  });
  await daemonPodRebalancer.stopMachineExecution(c.env.DB, switchedIds);
  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  logAudit({
    userId,
    action: 'machine.exec_disabled_all',
    ip,
    details: { count: switched.length },
  }, c.env.DB).catch(() => {});
  return c.json({ ok: true, execEnabled: false, devicesSwitchedOff: switched.length });
});

// GET /api/machines/:serverId/exec-audit — what was tried on this device, allowed and refused (hash and length only, never the command).
machinesRoutes.get('/:serverId/exec-audit', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId');
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const access = await resolveControlledMachineManagementAccess(c.env.DB, userId, serverId, Date.now());
  if (!access) return c.json({ error: 'not_found' }, 404);
  const limitRaw = Number(c.req.query('limit') ?? 50);
  const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
  const beforeRaw = c.req.query('before');
  const before = beforeRaw !== undefined && Number.isSafeInteger(Number(beforeRaw)) ? Number(beforeRaw) : undefined;
  const decisionRaw = c.req.query('decision');
  const decision = decisionRaw === 'allowed' || decisionRaw === 'denied' ? decisionRaw : undefined;
  const entries = await listMachineActionAudit(c.env.DB, serverId, {
    limit,
    ...(before !== undefined ? { before } : {}),
    ...(decision ? { decision } : {}),
  });
  return c.json({ entries });
});

/**
 * Store or clear the node's Windows sign-in secret so it can answer its own
 * lock screen while an authorized controller watches.
 *
 * The secret is relayed and never retained: it is not written to the database,
 * not placed in an audit detail, not logged, and not readable back through any
 * route. Only the boolean outcome the node reports is persisted, so the list
 * page can mark the node. Owner and active Participant use the same
 * centralized device-operation authority.
 */
machinesRoutes.post('/:serverId/auto-unlock', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId');
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const body = await c.req.json().catch(() => null);
  const parsed = z.object({
    secret: z.string()
      .min(1)
      .max(CONTROLLED_NODE_AUTO_UNLOCK_LIMITS.MAX_SECRET_LENGTH)
      .nullable(),
  }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);

  const owned = await resolveControlledMachineManagementAccess(c.env.DB, userId, serverId, Date.now());
  if (!owned) return c.json({ error: 'not_found' }, 404);
  // A node that never advertised auto unlock cannot answer this command; it
  // would simply not reply, and the caller would wait out the whole timeout
  // for what is really "this build does not have the feature".
  const capabilities = validateControlledNodeCapabilities(owned.controlled_capabilities);
  if (!capabilities.ok
    || !capabilities.value.includes(CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY)) {
    return c.json({ error: CONTROLLED_NODE_AUTO_UNLOCK_ERROR.UNSUPPORTED_PLATFORM }, 409);
  }

  const bridge = WsBridge.get(serverId);
  const generation = bridge.daemonConnectionGeneration();
  const requestId = randomUUID();
  const pending = registerPendingAutoUnlock(
    serverId,
    requestId,
    generation,
    AUTO_UNLOCK_TIMEOUT_MS,
  );
  const sent = bridge.trySendAutoUnlock(JSON.stringify({
    type: DAEMON_COMMAND_TYPES.CONTROLLED_NODE_AUTO_UNLOCK,
    requestId,
    action: parsed.data.secret === null
      ? CONTROLLED_NODE_AUTO_UNLOCK_ACTION.CLEAR
      : CONTROLLED_NODE_AUTO_UNLOCK_ACTION.SET,
    ...(parsed.data.secret === null ? {} : { secret: parsed.data.secret }),
  }), generation);
  if (sent !== 'sent') {
    cancelPendingAutoUnlock(requestId);
    if (sent === 'offline') daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    return c.json({ error: 'node_offline' }, 503);
  }
  const result = await pending;
  if (!result) return c.json({ error: 'node_timeout' }, 504);

  await c.env.DB.execute(
    `UPDATE servers SET auto_unlock_configured = $2
      WHERE id = $1`,
    [serverId, result.configured],
  );
  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  logAudit({
    userId,
    action: 'machine.auto_unlock',
    ip,
    // Records the decision, never the secret.
    details: { serverId, configured: result.configured, ok: result.ok },
  }, c.env.DB).catch(() => {});
  if (!result.ok) {
    return c.json({ error: result.error ?? 'store_failed', configured: result.configured }, 502);
  }
  return c.json({ ok: true, autoUnlockConfigured: result.configured });
});

// POST /api/machines/:serverId/remote-desktop-permissions — ask the machine to
// raise its own screen-recording prompt.
//
// The grant itself is never made here and cannot be: macOS shows that dialog
// only to a responsible signed application running in the console user's
// session, and only a human can answer it. All this endpoint does is ask the
// node to put it on screen.
machinesRoutes.post('/:serverId/remote-desktop-permissions', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId');
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const owned = await resolveControlledMachineManagementAccess(c.env.DB, userId, serverId, Date.now());
  if (!owned) return c.json({ error: 'not_found' }, 404);
  const now = Date.now();
  // Presence is load-bearing rather than cosmetic: the dialog appears on the
  // machine, so asking an offline one produces nothing an operator can see.
  const presence = await resolveEffectivePresenceState({
    serverId,
    dbNodeId: owned.node_id,
    dbStatus: owned.status,
    dbLastHeartbeatAt: owned.last_heartbeat_at,
    now,
  });
  if (!presence.online) {
    if (!WsBridge.find(serverId)?.isDaemonConnected()) {
      daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    }
    return c.json({ error: 'node_offline' }, 503);
  }
  const bridge = WsBridge.get(serverId);
  const delivery = bridge.tryRequestControlledNodeRemoteDesktopPermissions(bridge.daemonConnectionGeneration());
  if (delivery !== 'sent') {
    if (delivery === 'offline') daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    return c.json({ error: 'node_offline' }, 503);
  }
  logAudit({
    userId,
    action: 'machine.remote_desktop_permission_request',
    ip: (c.get('clientIp' as never) as string) ?? 'unknown',
    details: { serverId },
  }, c.env.DB).catch(() => {});
  return c.json({ ok: true }, 202);
});

// POST /api/machines/:serverId/remote-desktop-worker — operator quick repair.
machinesRoutes.post('/:serverId/remote-desktop-worker', requireAuth({ allowBindOnlyKey: true }), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId');
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const owned = await resolveControlledMachineManagementAccess(c.env.DB, userId, serverId, Date.now());
  if (!owned) return c.json({ error: 'not_found' }, 404);
  if (isImcodesVersionOutdated(owned.daemon_version, process.env.APP_VERSION)) {
    return c.json({ error: 'node_update_pending' }, 409);
  }
  const now = Date.now();
  const presence = await resolveEffectivePresenceState({
    serverId,
    dbNodeId: owned.node_id,
    dbStatus: owned.status,
    dbLastHeartbeatAt: owned.last_heartbeat_at,
    now,
  });
  if (!presence.online) {
    if (!WsBridge.find(serverId)?.isDaemonConnected()) {
      daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    }
    return c.json({ error: 'node_offline' }, 503);
  }
  const bridge = WsBridge.get(serverId);
  const generation = bridge.daemonConnectionGeneration();
  const dispatchResult = bridge.tryInstallControlledNodeRemoteDesktopWorker(generation);
  if (dispatchResult === 'already_configuring') {
    return c.json({ ok: true, configuring: true }, 202);
  }
  if (dispatchResult === 'not_installable') {
    return c.json({ error: 'remote_desktop_worker_not_installable' }, 409);
  }
  if (dispatchResult !== 'sent') {
    if (dispatchResult === 'offline') daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    return c.json({ error: 'node_offline' }, 503);
  }
  const ip = (c.get('clientIp' as never) as string) ?? 'unknown';
  logAudit({
    userId,
    action: 'machine.remote_desktop_worker_install',
    ip,
    details: { serverId },
  }, c.env.DB).catch(() => {});
  return c.json({ ok: true }, 202);
});

// POST /api/machines/:serverId/remote-desktop-worker/refresh — explicitly
// request one independent worker refresh on a controlled node. This is not a
// daemon upgrade and is deliberately separate from the first-install/repair
// endpoint above.
machinesRoutes.post('/:serverId/remote-desktop-worker/refresh', requireAuth(), async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('serverId');
  if (!serverId) return c.json({ error: 'invalid_body' }, 400);
  const owned = await resolveControlledMachineManagementAccess(c.env.DB, userId, serverId, Date.now());
  if (!owned) return c.json({ error: 'not_found' }, 404);
  const capabilities = validateControlledNodeCapabilities(owned.controlled_capabilities);
  if (!capabilities.ok || !supportsControlledNodeWorkerRefresh(capabilities.value)) {
    return c.json({ error: 'remote_desktop_worker_refresh_unsupported' }, 409);
  }
  const now = Date.now();
  const presence = await resolveEffectivePresenceState({
    serverId,
    dbNodeId: owned.node_id,
    dbStatus: owned.status,
    dbLastHeartbeatAt: owned.last_heartbeat_at,
    now,
  });
  if (!presence.online) {
    if (!WsBridge.find(serverId)?.isDaemonConnected()) {
      daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    }
    return c.json({ error: 'node_offline' }, 503);
  }
  const bridge = WsBridge.get(serverId);
  const generation = bridge.daemonConnectionGeneration();
  const delivery = bridge.tryRefreshControlledNodeRemoteDesktopWorker(generation);
  if (delivery !== 'sent') {
    if (delivery === 'offline') daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    return c.json({
      error: delivery === 'generation_changed' ? 'node_connection_changed' : 'node_offline',
    }, delivery === 'generation_changed' ? 409 : 503);
  }
  logAudit({
    userId,
    action: 'machine.remote_desktop_worker_refresh',
    ip: (c.get('clientIp' as never) as string) ?? 'unknown',
    details: { serverId },
  }, c.env.DB).catch(() => {});
  return c.json({ ok: true }, 202);
});
