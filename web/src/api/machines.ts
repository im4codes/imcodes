/**
 * Web client for the server-native, owner-scoped controllable-machine list
 * (`/api/machines`). Session-authenticated and daemon-independent: presence is
 * read from the DB (F1), so no `serverId` is sent — `apiFetch` handles cookie
 * credentials + CSRF automatically, mirroring `api/aliases.ts`.
 *
 * Returns the composer-facing machine DTO used by the `^^(nodeId)` quick-reference
 * (canonical nodeId + deprecated refName alias + render-only display name). Offline
 * machines are included for display; the picker renders them non-selectable.
 */
import {
  FILE_TRANSFER_DIRECTORY_MAX_ENTRIES,
  FILE_TRANSFER_PATH_MAX_BYTES,
  type FileDirectoryEntry,
  type FileDirectoryListQuery,
} from '@shared/transport/file-transfer.js';
import { sanitizeServerRemarkForRead } from '@shared/server-remark.js';
import {
  compareControlledNodeArtifactPairs,
  CONTROLLED_NODE_ARCH_X64,
  CONTROLLED_NODE_MINT_ERRORS,
  CONTROLLED_NODE_OS_LINUX,
  CONTROLLED_NODE_REMOTE_LINKS_PATH,
  CONTROLLED_NODE_REMOTE_LINK_TEAM_STATUS,
  CONTROLLED_NODE_TICKET_DELIVERY,
  controlledNodeArtifactKey,
  isCanonicalControlledNodePair,
  isControlledNodeInstallCode,
  isControlledNodeArtifactArch,
  isControlledNodeArtifactSha256,
  isControlledNodeOs,
  isControlledNodeTicketDelivery,
  type ControlledNodeArtifactArch,
  type ControlledNodeArtifactPair,
  type ControlledNodeOs,
  type ControlledNodeRemoteLinkMetadata,
  type ControlledNodeRemoteLinkTeamStatus,
  type ControlledNodeTicketDelivery,
} from '@shared/controlled-node-artifacts.js';
import {
  MACHINE_API_PATH,
  MACHINE_HOST_LINK_ROUTE,
  MACHINE_IDENTITY_UNAVAILABLE,
} from '@shared/machine-reference.js';
import { CONTROLLED_NODE_ABI_EDGE, CONTROLLED_NODE_ABI_MODERN, CONTROLLED_NODE_ABI_PROFILE_FIELD, normalizeControlledNodeAbiProfile, type ControlledNodeAbiProfile } from '@shared/controlled-node-abi.js';
import { isControlledNodeId } from '@shared/controlled-node-identity.js';
import { CONTROLLED_NODE_UPGRADE_STATUS, type ControlledNodeUpgradeStatus } from '@shared/daemon-upgrade.js';
import type { DaemonUpgradeStatusSnapshot, DaemonUpgradeLifecycleStatus } from '@shared/daemon-upgrade.js';
import { REMOTE_DESKTOP_CAPABILITY } from '@shared/remote-desktop.js';
import { isMachineAccessRole, MACHINE_ACCESS_ROLES, type MachineAccessRole } from '@shared/remote-exec.js';
import {
  validateControlledNodeCapabilities,
  type ControlledNodeCapability,
} from '@shared/controlled-node-capabilities.js';
import {
  apiFetch,
  getApiBaseUrl,
  getExpectedUserId,
  type AttachmentRefResponse,
} from '../api.js';

export type { ControlledNodeArtifactArch, ControlledNodeOs };

/** One controllable machine as shown in the composer picker. */
/**
 * A synthetic machine entry for the daemon's own host.
 *
 * The daemon is not a controlled node, so it has no row in the machine list —
 * but `RemoteDesktopPanel` is keyed by `serverId` and needs a `MachineListItem`.
 * The fields the panel gates on are asserted here because the daemon already
 * proved them by advertising a complete remote-desktop capability profile.
 * OS metadata is deliberately absent: it is descriptive and must not become
 * launch authority.
 */
export function daemonRemoteDesktopMachine(
  serverId: string,
  displayName: string | null,
): MachineListItem {
  return {
    serverId,
    refName: '',
    displayName: displayName?.trim() || MACHINE_IDENTITY_UNAVAILABLE,
    online: true,
    execEnabled: true,
    accessRole: 'owner',
    capabilities: [REMOTE_DESKTOP_CAPABILITY],
  };
}

export interface MachineListItem {
  serverId: string;
  /** Canonical controlled-node public identity; absent only for synthetic full-daemon hosts. */
  nodeId?: string;
  /** Canonical physical-host identity. Required for Owner guest-access management. */
  remoteDesktopHostId?: string;
  refName: string;
  displayName: string;
  remark?: string | null;
  os?: string;
  online: boolean;
  lastSeenMs?: number;
  boundAtMs?: number;
  onlineSinceMs?: number;
  lastOfflineAtMs?: number;
  execEnabled: boolean;
  accessRole?: MachineAccessRole;
  /** Browser-only label management. Legacy absence never grants a non-owner authority. */
  canRename?: boolean;
  capabilities?: ControlledNodeCapability[];
  /** The node's own reported release. Absent on old Servers and unreported nodes. */
  daemonVersion?: string;
  /** Server-computed: that release is older than the Server's target. */
  updateAvailable?: boolean;
  upgradeStatus?: ControlledNodeUpgradeStatus;
  upgradeTargetVersion?: string;
  upgradeReason?: string;
  latestVersion?: string;
  upgrade?: {
    upgradeId: string;
    targetVersion: string;
    status: DaemonUpgradeLifecycleStatus;
    reason?: string;
    updatedAt: number;
    lastResult?: string;
  };
  workerRefresh?: {
    attemptId: string;
    phase: 'started' | 'deferred' | 'succeeded' | 'failed';
    installedVersion?: string;
    targetVersion?: string;
    artifactSha256?: string;
    reason?: string;
    recordedAt: number;
  };
  /** The node holds a sign-in secret for auto unlock. Never the secret itself. */
  autoUnlockConfigured?: boolean;
  /**
   * The daemon this node shares a machine with, when it was enrolled to give
   * that daemon login-screen control. The remote-control button on that daemon
   * steers here rather than opening a second session on the same desktop.
   */
  hostServerId?: string;
  /**
   * Every group this machine is in. Absent means none, which is how every
   * machine starts; a machine can be in several at once.
   */
  teamIds?: string[];
  teamNames?: string[];
  accountUserId?: string;
  accountBadge?: string;
}

/** Identifies one downloadable artifact in the canonical OS+arch matrix. */
export interface ControlledNodeArtifactSelection extends ControlledNodeArtifactPair {}

/** Per-artifact metadata returned by GET /api/enroll/v2/availability. */
export interface ControlledNodeArtifactMetadata extends ControlledNodeArtifactPair {
  os: ControlledNodeOs;
  arch: ControlledNodeArtifactArch;
  filename: string;
  sizeBytes: number;
  sha256: string;
}

/** Availability payload: empty catalog is distinct from a fetch failure (thrown). */
export interface ControlledNodeAvailability {
  available: ControlledNodeOs[];
  artifacts: ControlledNodeArtifactMetadata[];
  /** Whether all server redeem replicas support grouped enrollment tickets (`target_team_id`). */
  targetGroupReady?: boolean;
}

/** Minted download ticket from POST /api/enroll/v2/ticket. */
export interface ControlledNodeExecutableTicket extends ControlledNodeArtifactPair {
  version: 2;
  ticket: string;
  ticketId: string;
  os: ControlledNodeOs;
  arch: ControlledNodeArtifactArch;
  filename: string;
  sizeBytes: number;
  sha256: string;
  expiresAt: number | null;
  /** How this ticket is meant to reach the machine; decides its lifetime. */
  delivery: ControlledNodeTicketDelivery;
  ownerUserId: string;
  /**
   * The line the operator pastes into a terminal, present only for the
   * `install_command` delivery. Older servers do not send it.
   */
  installCommand?: string;
  /** The code inside that line, for a daemon to run the same install itself. */
  installCode?: string;
  /** Linux x64 only: true when the minted one-line installer installs Remote Desktop. */
  withRemoteDesktop?: boolean;
}

export interface MachineAccountScopeOptions {
  accountUserId?: string | null;
}

function machineAccountScope(options?: MachineAccountScopeOptions): { accountUserId: string | null } | Record<string, never> {
  return options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {};
}

export async function createMachineFileHandle(
  serverId: string,
  path: string,
  signal?: AbortSignal,
  options?: MachineAccountScopeOptions,
): Promise<AttachmentRefResponse> {
  const result = await apiFetch<{ ok: boolean; attachment: AttachmentRefResponse }>(
    `/api/server/${encodeURIComponent(serverId)}/machine-file-handle`,
    { method: 'POST', body: JSON.stringify({ path }), signal, ...machineAccountScope(options) },
  );
  if (!result.ok || !result.attachment) throw new Error('machine_file_handle_failed');
  return result.attachment;
}

export interface MachineDirectoryList {
  resolvedPath: string;
  entries: FileDirectoryEntry[];
  /** More entries matched the query than `entries` carries; only a node that answers queries says so. */
  truncated?: true;
  total?: number;
  /** The order was computed over only part of the matches (stat limit / time budget), cut or not. */
  partial?: true;
}

/** A finite, non-negative number or nothing: a malformed metadata field is dropped, never shown as 0 or NaN. */
function metadataNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export async function listMachineDirectories(
  serverId: string,
  path: string,
  signal?: AbortSignal,
  query?: FileDirectoryListQuery,
  options?: MachineAccountScopeOptions,
): Promise<MachineDirectoryList> {
  const result = await apiFetch<{ ok?: boolean; resolvedPath?: unknown; entries?: unknown; truncated?: unknown; total?: unknown; partial?: unknown }>(
    `/api/server/${encodeURIComponent(serverId)}/machine-file-list`,
    { method: 'POST', body: JSON.stringify(query ? { path, query } : { path }), signal, ...machineAccountScope(options) },
  );
  if (result.ok !== true
    || typeof result.resolvedPath !== 'string'
    || new TextEncoder().encode(result.resolvedPath).byteLength > FILE_TRANSFER_PATH_MAX_BYTES
    || !Array.isArray(result.entries)
    || result.entries.length > FILE_TRANSFER_DIRECTORY_MAX_ENTRIES) {
    throw new Error('machine_file_list_failed');
  }
  const entries = result.entries.filter((entry): entry is FileDirectoryEntry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const candidate = entry as Partial<FileDirectoryEntry>;
    return typeof candidate.name === 'string'
      && typeof candidate.path === 'string'
      && typeof candidate.isDir === 'boolean'
      && typeof candidate.hidden === 'boolean';
  });
  if (entries.length !== result.entries.length) throw new Error('machine_file_list_failed');
  const sanitized = entries.map((entry): FileDirectoryEntry => {
    const { size, mtimeMs, birthtimeMs, ...base } = entry;
    return {
      ...base,
      ...(metadataNumber(size) !== undefined ? { size: size as number } : {}),
      ...(metadataNumber(mtimeMs) !== undefined ? { mtimeMs: mtimeMs as number } : {}),
      ...(metadataNumber(birthtimeMs) !== undefined ? { birthtimeMs: birthtimeMs as number } : {}),
    };
  });
  const total = metadataNumber(result.total);
  const truncated = result.truncated === true && total !== undefined && Number.isSafeInteger(total);
  return {
    resolvedPath: result.resolvedPath,
    entries: sanitized,
    ...(truncated ? { truncated: true as const, total } : {}),
    ...(result.partial === true ? { partial: true as const } : {}),
  };
}

/**
 * Ask a controlled node running macOS to reveal its native Full Disk Access
 * settings pane, in the signed-in user's own session, so they can grant it
 * to the daemon themselves. Call this after `listMachineDirectories` throws
 * an `ApiError` whose `code` is
 * `FILE_TRANSFER_DIRECTORY_LIST_ERROR.MACOS_FULL_DISK_ACCESS_REQUIRED`.
 * Throws on failure; the thrown `ApiError.code` is one of
 * `MACOS_OPEN_FULL_DISK_ACCESS_ERROR` (or a transport code such as
 * `daemon_offline`/`timeout`).
 */
export async function openMacosFullDiskAccessSettings(
  serverId: string,
  signal?: AbortSignal,
): Promise<void> {
  const result = await apiFetch<{ ok?: boolean }>(
    `/api/server/${encodeURIComponent(serverId)}/macos-open-full-disk-access`,
    { method: 'POST', body: JSON.stringify({}), signal },
  );
  if (result.ok !== true) throw new Error('macos_open_full_disk_access_failed');
}

const ENROLL_V2_AVAILABILITY_PATH = '/api/enroll/v2/availability';
const ENROLL_V2_TICKET_PATH = '/api/enroll/v2/ticket';
const ENROLL_V2_BOOTSTRAP_PATH = '/api/enroll/v2/bootstrap';

export function artifactSelectionKey(sel: ControlledNodeArtifactSelection): string {
  return controlledNodeArtifactKey(sel.os, sel.arch, sel.abiProfile);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function normalizeArtifact(raw: unknown): ControlledNodeArtifactMetadata | null {
  if (!isRecord(raw)) return null;
  const os = typeof raw.os === 'string' && isControlledNodeOs(raw.os) ? raw.os : null;
  const arch = typeof raw.arch === 'string' && isControlledNodeArtifactArch(raw.arch) ? raw.arch : null;
  const filename = typeof raw.filename === 'string' ? raw.filename : '';
  const sizeBytes = typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes) ? raw.sizeBytes : null;
  const sha256 = typeof raw.sha256 === 'string' && isControlledNodeArtifactSha256(raw.sha256) ? raw.sha256 : null;
  if (!os || !arch || !filename || sizeBytes === null || sizeBytes < 0 || !sha256) return null;
  const abiProfile = normalizeControlledNodeAbiProfile(raw.abiProfile);
  if (!abiProfile || !isCanonicalControlledNodePair(os, arch, abiProfile)) return null;
  return { os, arch, filename, sizeBytes, sha256,
    ...(raw.abiProfile !== undefined ? { abiProfile } : {}),
  };
}

function normalizeAvailability(res: unknown): ControlledNodeAvailability {
  if (!isRecord(res)) return { available: [], artifacts: [] };
  const available = Array.isArray(res.available)
    ? res.available.filter((o): o is ControlledNodeOs => typeof o === 'string' && isControlledNodeOs(o))
    : [];
  const artifacts = Array.isArray(res.artifacts)
    ? res.artifacts.map(normalizeArtifact).filter((a): a is ControlledNodeArtifactMetadata => a !== null)
    : [];
  const targetGroupReady = typeof res.targetGroupReady === 'boolean' ? res.targetGroupReady : undefined;
  return targetGroupReady === undefined ? { available, artifacts } : { available, artifacts, targetGroupReady };
}

function normalizeTicket(res: unknown, expectedOwnerUserId: string): ControlledNodeExecutableTicket {
  if (!isRecord(res)) throw new Error('invalid_ticket_response');
  if (res.version !== 2) throw new Error('invalid_ticket_response');
  const ticket = typeof res.ticket === 'string' ? res.ticket : '';
  const ticketId = typeof res.ticketId === 'string'
    ? res.ticketId
    : typeof res.id === 'string'
      ? res.id
      : '';
  const os = typeof res.os === 'string' && isControlledNodeOs(res.os) ? res.os : null;
  const arch = typeof res.arch === 'string' && isControlledNodeArtifactArch(res.arch) ? res.arch : null;
  const filename = typeof res.filename === 'string' ? res.filename : '';
  const sizeBytes = typeof res.sizeBytes === 'number' && Number.isFinite(res.sizeBytes) ? res.sizeBytes : null;
  const sha256 = typeof res.sha256 === 'string' && isControlledNodeArtifactSha256(res.sha256) ? res.sha256 : null;
  const ownerUserId = typeof res.ownerUserId === 'string' ? res.ownerUserId : '';
  // A server that predates delivery modes minted a browser-window ticket, which
  // is the safe assumption: it under-promises the lifetime rather than over.
  const delivery = isControlledNodeTicketDelivery(res.delivery)
    ? res.delivery
    : CONTROLLED_NODE_TICKET_DELIVERY.BROWSER;
  const expiresAt = typeof res.expiresAt === 'number' && Number.isFinite(res.expiresAt)
    ? res.expiresAt
    : res.expiresAt === null && delivery === CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK
      ? null
      : undefined;
  const installCommand = typeof res.installCommand === 'string' && res.installCommand.length > 0
    ? res.installCommand
    : undefined;
  const installCode = isControlledNodeInstallCode(res.installCode) ? res.installCode : undefined;
  const withRemoteDesktop = res.withRemoteDesktop === true ? true : undefined;
  if (ownerUserId && ownerUserId !== expectedOwnerUserId) {
    throw new Error(CONTROLLED_NODE_MINT_ERRORS.AUTH_IDENTITY_CHANGED);
  }
  if (!ticket || !ticketId || !os || !arch || !filename || sizeBytes === null || !sha256 || expiresAt === undefined || !ownerUserId) {
    throw new Error('invalid_ticket_response');
  }
  const abiProfile = normalizeControlledNodeAbiProfile(res.abiProfile);
  if (!abiProfile || !isCanonicalControlledNodePair(os, arch, abiProfile)) throw new Error('invalid_ticket_response');
  return {
    version: 2, ticket, ticketId, os, arch, filename, sizeBytes, sha256,
    expiresAt, delivery, ownerUserId,
    ...(abiProfile !== CONTROLLED_NODE_ABI_MODERN ? { abiProfile } : {}),
    ...(installCommand ? { installCommand } : {}),
    ...(installCode ? { installCode } : {}),
    ...(withRemoteDesktop ? { withRemoteDesktop } : {}),
  };
}

/** Build download targets: one per canonical (os, arch) artifact with explicit arch. */
export function buildControlledNodeDownloadTargets(res: ControlledNodeAvailability): ControlledNodeArtifactSelection[] {
  const targets = res.artifacts
    .filter((a) => isCanonicalControlledNodePair(a.os, a.arch, a.abiProfile))
    .map((a) => ({ os: a.os, arch: a.arch, ...(a.abiProfile ? { abiProfile: a.abiProfile } : {}) }));
  return [...targets].sort(compareControlledNodeArtifactPairs);
}

/**
 * Select UI download targets per canonical `(os, arch)` platform:
 * returns only verified Rust `edge` (`CONTROLLED_NODE_ABI_EDGE`) targets.
 * Legacy `modern` and `linux-glibc217` artifacts are retired from downloads and
 * never returned as fallbacks when an `edge` build is absent.
 */
export function selectPreferredControlledNodeDownloadTargets(
  res: ControlledNodeAvailability,
  _options?: { includeHeadlessCompat?: boolean },
): ControlledNodeArtifactSelection[] {
  const seen = new Set<string>();
  const preferred: ControlledNodeArtifactSelection[] = [];
  for (const target of buildControlledNodeDownloadTargets(res)) {
    if (normalizeControlledNodeAbiProfile(target.abiProfile) !== CONTROLLED_NODE_ABI_EDGE) {
      continue;
    }
    const key = `${target.os}:${target.arch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    preferred.push({ os: target.os, arch: target.arch, abiProfile: CONTROLLED_NODE_ABI_EDGE });
  }
  return preferred;
}

/** Group ids/names, keeping only the strings a caller can actually use. */
function normalizeGroupIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : [];
}

function normalizeMachine(raw: unknown): MachineListItem | null {
  if (!isRecord(raw)) return null;
  const serverId = typeof raw.serverId === 'string' ? raw.serverId : '';
  const nodeId = isControlledNodeId(raw.nodeId) ? raw.nodeId : null;
  const refName = typeof raw.refName === 'string' ? raw.refName : '';
  if (!serverId || !nodeId) return null;
  const capabilities = validateControlledNodeCapabilities(raw.capabilities);
  const remark = sanitizeServerRemarkForRead(raw.remark);
  return {
    serverId,
    nodeId,
    ...(typeof raw.remoteDesktopHostId === 'string' && raw.remoteDesktopHostId
      ? { remoteDesktopHostId: raw.remoteDesktopHostId }
      : {}),
    refName,
    displayName: typeof raw.displayName === 'string' && raw.displayName ? raw.displayName : nodeId,
    ...(remark ? { remark } : {}),
    ...(typeof raw.os === 'string' && raw.os ? { os: raw.os } : {}),
    online: raw.online === true,
    ...(typeof raw.lastSeenMs === 'number' && Number.isFinite(raw.lastSeenMs) && raw.lastSeenMs >= 0
      ? { lastSeenMs: raw.lastSeenMs }
      : {}),
    ...(typeof raw.boundAtMs === 'number' && Number.isFinite(raw.boundAtMs) && raw.boundAtMs >= 0
      ? { boundAtMs: raw.boundAtMs } : {}),
    ...(raw.online === true && typeof raw.onlineSinceMs === 'number' && Number.isFinite(raw.onlineSinceMs) && raw.onlineSinceMs >= 0
      ? { onlineSinceMs: raw.onlineSinceMs } : {}),
    ...(typeof raw.lastOfflineAtMs === 'number' && Number.isFinite(raw.lastOfflineAtMs) && raw.lastOfflineAtMs >= 0
      ? { lastOfflineAtMs: raw.lastOfflineAtMs } : {}),
    execEnabled: raw.execEnabled === true,
    // Old Servers return owned machines only and omit this field. A present but
    // malformed role fails closed in the UI; Server-side action checks remain
    // authoritative either way.
    accessRole: raw.accessRole === undefined
      ? 'owner'
      : isMachineAccessRole(raw.accessRole) ? raw.accessRole : 'viewer',
    ...(raw.canRename === true && raw.accessRole === MACHINE_ACCESS_ROLES[2] ? { canRename: true } : {}),
    ...(capabilities.ok && capabilities.value.length > 0 ? { capabilities: capabilities.value } : {}),
    ...(typeof raw.daemonVersion === 'string' && raw.daemonVersion ? { daemonVersion: raw.daemonVersion } : {}),
    ...(raw.updateAvailable === true ? { updateAvailable: true } : {}),
    ...(Object.values(CONTROLLED_NODE_UPGRADE_STATUS).includes(raw.upgradeStatus as ControlledNodeUpgradeStatus)
      ? { upgradeStatus: raw.upgradeStatus as ControlledNodeUpgradeStatus }
      : {}),
    ...(typeof raw.upgradeTargetVersion === 'string' && raw.upgradeTargetVersion
      ? { upgradeTargetVersion: raw.upgradeTargetVersion }
      : {}),
    ...(typeof raw.upgradeReason === 'string' && raw.upgradeReason
      ? { upgradeReason: raw.upgradeReason }
      : {}),
    ...(isRecord(raw.workerRefresh)
      && typeof raw.workerRefresh.attemptId === 'string'
      && typeof raw.workerRefresh.phase === 'string'
      && ['started', 'deferred', 'succeeded', 'failed'].includes(raw.workerRefresh.phase)
      && typeof raw.workerRefresh.recordedAt === 'number'
      ? {
        workerRefresh: {
          attemptId: raw.workerRefresh.attemptId,
          phase: raw.workerRefresh.phase as 'started' | 'deferred' | 'succeeded' | 'failed',
          ...(typeof raw.workerRefresh.installedVersion === 'string' ? { installedVersion: raw.workerRefresh.installedVersion } : {}),
          ...(typeof raw.workerRefresh.targetVersion === 'string' ? { targetVersion: raw.workerRefresh.targetVersion } : {}),
          ...(typeof raw.workerRefresh.artifactSha256 === 'string' ? { artifactSha256: raw.workerRefresh.artifactSha256 } : {}),
          ...(typeof raw.workerRefresh.reason === 'string' ? { reason: raw.workerRefresh.reason } : {}),
          recordedAt: raw.workerRefresh.recordedAt,
        },
      }
      : {}),
    ...(raw.autoUnlockConfigured === true ? { autoUnlockConfigured: true } : {}),
    ...(typeof raw.hostServerId === 'string' && raw.hostServerId
      ? { hostServerId: raw.hostServerId }
      : {}),
    // The groups this machine is in. This function rebuilds the object field by
    // field, so anything not named here is dropped -- which is exactly what
    // happened once already: the server sent them, the UI never saw them, and a
    // machine never appeared to join a group at all.
    ...(normalizeGroupIds(raw.teamIds).length > 0
      ? {
        teamIds: normalizeGroupIds(raw.teamIds),
        ...(normalizeGroupIds(raw.teamNames).length === normalizeGroupIds(raw.teamIds).length
          ? { teamNames: normalizeGroupIds(raw.teamNames) }
          : {}),
      }
      : {}),
  };
}

function extractMachineList(res: unknown): MachineListItem[] {
  const rawList = isRecord(res) && Array.isArray(res.machines) ? res.machines : Array.isArray(res) ? res : [];
  const out: MachineListItem[] = [];
  for (const raw of rawList) {
    const m = normalizeMachine(raw);
    if (m) out.push(m);
  }
  return out;
}

/**
 * List the caller's controllable machines with DB-backed presence. Does NOT
 * swallow errors — the send path relies on distinguishing "loaded (empty)" from
 * "load failed" before attaching a marker resolution (fail-closed).
 */
export async function listControllableMachines(
  options?: { accountUserId?: string | null },
): Promise<MachineListItem[]> {
  const res = await apiFetch<unknown>(MACHINE_API_PATH, {
    ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
  });
  return extractMachineList(res);
}

export interface MachineUpgradeStatus {
  currentVersion: string | null;
  latestVersion: string | null;
  upgrade?: DaemonUpgradeStatusSnapshot;
}

export async function getMachineUpgradeStatus(
  serverId: string,
  options?: MachineAccountScopeOptions,
): Promise<MachineUpgradeStatus> {
  return apiFetch<MachineUpgradeStatus>(
    `${MACHINE_API_PATH.replace('/api/machines', '/api/server')}/${encodeURIComponent(serverId)}/upgrade`,
    machineAccountScope(options),
  );
}

export async function requestMachineUpgrade(
  serverId: string,
  options?: MachineAccountScopeOptions,
): Promise<MachineUpgradeStatus & { upgradeId?: string; deliveryStatus?: string; reason?: string }> {
  return apiFetch<MachineUpgradeStatus & { upgradeId?: string; deliveryStatus?: string; reason?: string }>(
    `${MACHINE_API_PATH.replace('/api/machines', '/api/server')}/${encodeURIComponent(serverId)}/upgrade`,
    { method: 'POST', ...machineAccountScope(options) },
  );
}

/** Enable/disable remote exec for a controlled machine (owner-scoped). */
export async function setMachineExecEnabled(
  serverId: string,
  enabled: boolean,
  options?: MachineAccountScopeOptions,
): Promise<void> {
  await apiFetch(`${MACHINE_API_PATH}/${encodeURIComponent(serverId)}/exec-enabled?serverId=${encodeURIComponent(serverId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled }),
    ...machineAccountScope(options),
  });
}

/** Retry a controlled-node upgrade after a terminal or deferred state. */
export async function upgradeControlledMachine(
  serverId: string,
  options?: MachineAccountScopeOptions,
): Promise<void> {
  await apiFetch(`${MACHINE_API_PATH}/${encodeURIComponent(serverId)}/upgrade?serverId=${encodeURIComponent(serverId)}`, {
    method: 'POST',
    ...machineAccountScope(options),
  });
}

/** Ask a supported, online controlled node to fetch its missing signed worker bundle. */
export async function installMachineRemoteDesktopWorker(
  serverId: string,
  options?: MachineAccountScopeOptions,
): Promise<void> {
  await apiFetch(`${MACHINE_API_PATH}/${encodeURIComponent(serverId)}/remote-desktop-worker?serverId=${encodeURIComponent(serverId)}`, {
    method: 'POST',
    ...machineAccountScope(options),
  });
}

/** Ask an online controlled node to refresh its independently released worker. */
export async function refreshMachineRemoteDesktopWorker(
  serverId: string,
  options?: MachineAccountScopeOptions,
): Promise<void> {
  await apiFetch(`${MACHINE_API_PATH}/${encodeURIComponent(serverId)}/remote-desktop-worker/refresh?serverId=${encodeURIComponent(serverId)}`, {
    method: 'POST',
    ...machineAccountScope(options),
  });
}

/**
 * Ask an online controlled node to raise its own permission dialog.
 *
 * Nothing is granted here and nothing can be: macOS shows that dialog only to
 * a responsible signed application in the console user's session, and only a
 * human can answer it. This asks the machine to ask.
 */
export async function requestMachineRemoteDesktopPermissions(
  serverId: string,
  options?: MachineAccountScopeOptions,
): Promise<void> {
  await apiFetch(`${MACHINE_API_PATH}/${encodeURIComponent(serverId)}/remote-desktop-permissions?serverId=${encodeURIComponent(serverId)}`, {
    method: 'POST',
    ...machineAccountScope(options),
  });
}

/** Rename a controlled machine's render-only display name. */
/**
 * Store or clear the node's Windows sign-in secret. Write-only: the value is
 * sent once and can never be read back, and the response carries only whether
 * the node now holds one.
 */
export async function setMachineAutoUnlock(
  serverId: string,
  secret: string | null,
  options?: MachineAccountScopeOptions,
): Promise<{ autoUnlockConfigured: boolean }> {
  const response = await apiFetch(`${MACHINE_API_PATH}/${encodeURIComponent(serverId)}/auto-unlock?serverId=${encodeURIComponent(serverId)}`, {
    method: 'POST',
    body: JSON.stringify({ secret }),
    ...machineAccountScope(options),
  }) as { autoUnlockConfigured?: boolean };
  return { autoUnlockConfigured: response?.autoUnlockConfigured === true };
}

export async function renameMachine(
  serverId: string,
  displayName: string,
  options?: MachineAccountScopeOptions,
): Promise<void> {
  await apiFetch(`${MACHINE_API_PATH}/${encodeURIComponent(serverId)}/display-name`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ displayName }),
    ...machineAccountScope(options),
  });
}

export async function updateMachineRemark(
  serverId: string,
  remark: string | null,
  options?: MachineAccountScopeOptions,
): Promise<string | null> {
  const res = await apiFetch<{ ok?: boolean; remark?: string | null }>(
    `${MACHINE_API_PATH}/${encodeURIComponent(serverId)}/remark`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ remark }),
      ...machineAccountScope(options),
    },
  );
  return sanitizeServerRemarkForRead(res?.remark);
}

/** Revoke a controlled machine (owner kill-switch): drops it and terminates its connection. */
export async function revokeMachine(
  serverId: string,
  options?: MachineAccountScopeOptions,
): Promise<void> {
  await apiFetch(`${MACHINE_API_PATH}/${encodeURIComponent(serverId)}/revoke?serverId=${encodeURIComponent(serverId)}`, {
    method: 'POST',
    ...machineAccountScope(options),
  });
}

/**
 * Fetch controlled-node artifact availability + metadata. Throws on request
 * failure so callers can distinguish an empty catalog from a load error.
 */
export async function listAvailableExecutables(): Promise<ControlledNodeAvailability> {
  const res = await apiFetch<unknown>(ENROLL_V2_AVAILABILITY_PATH);
  return normalizeAvailability(res);
}

/** @deprecated Prefer {@link listAvailableExecutables} for artifact metadata. */
export async function listAvailableExecutableOses(): Promise<string[]> {
  const { artifacts } = await listAvailableExecutables();
  return [...new Set(artifacts.map((a) => a.os))];
}

/**
 * Put a machine in one group, or take it out of that one.
 *
 * A machine can be in several groups, so this names the group it is joining or
 * leaving and does not touch the others. Leaving is the owner's alone to do: a
 * machine belongs to whoever installed it, so losing a role in a group must
 * never leave them unable to get their own machine back out of it.
 */
export async function setMachineGroupMembership(
  serverId: string,
  teamId: string,
  member: boolean,
  options?: MachineAccountScopeOptions,
): Promise<void> {
  await apiFetch(`/api/machines/desk-binding?serverId=${encodeURIComponent(serverId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ teamId, member }),
    ...machineAccountScope(options),
  });
}

/**
 * Declare which daemon this controlled node shares a computer with, or clear it
 * with `null`. Owner-only. That daemon's remote-desktop button then opens this
 * node instead of offering to install one.
 */
export async function setMachineHostServer(
  serverId: string,
  hostServerId: string | null,
  options?: MachineAccountScopeOptions,
): Promise<void> {
  await apiFetch(`${MACHINE_API_PATH}${MACHINE_HOST_LINK_ROUTE}?serverId=${encodeURIComponent(serverId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostServerId }),
    ...machineAccountScope(options),
  });
}

/** Mint a one-time download ticket (POST /api/enroll/v2/ticket). */
export async function mintControlledNodeExecutableTicket(
  selection: ControlledNodeArtifactSelection,
  /**
   * The daemon whose machine this install is for, when enrolling to give that
   * machine login-screen control. Recorded on the enrolment so both installs are
   * known to share a machine and the browser keeps offering one entry.
   */
  hostServerId?: string,
  /**
   * Defaults to a browser sitting at the machine. Pass `remote_link` when the
   * operator will carry the link to a different machine and open it there.
   */
  delivery: ControlledNodeTicketDelivery = CONTROLLED_NODE_TICKET_DELIVERY.BROWSER,
  /** Optional machine group (`teams.id`) to auto-assign newly enrolled nodes into. */
  teamId?: string,
  options?: { withRemoteDesktop?: boolean },
): Promise<ControlledNodeExecutableTicket> {
  const expectedOwnerUserId = getExpectedUserId();
  if (!expectedOwnerUserId) {
    throw new Error(CONTROLLED_NODE_MINT_ERRORS.AUTH_IDENTITY_EXPECTATION_REQUIRED);
  }
  const trimmedTeamId = teamId?.trim() || undefined;
  const requestedAbiProfile = selection.abiProfile === undefined
    ? CONTROLLED_NODE_ABI_EDGE
    : normalizeControlledNodeAbiProfile(selection.abiProfile);
  if (!requestedAbiProfile || !isCanonicalControlledNodePair(selection.os, selection.arch, requestedAbiProfile)) {
    throw new Error('controlled_node_non_canonical_pair');
  }
  const withRemoteDesktop = selection.os === CONTROLLED_NODE_OS_LINUX
    && selection.arch === CONTROLLED_NODE_ARCH_X64
    && options?.withRemoteDesktop === true;
  const res = await apiFetch<unknown>(ENROLL_V2_TICKET_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      version: 2,
      os: selection.os,
      arch: selection.arch,
      [CONTROLLED_NODE_ABI_PROFILE_FIELD]: requestedAbiProfile,
      ...(hostServerId ? { hostServerId } : {}),
      ...(trimmedTeamId ? { teamId: trimmedTeamId } : {}),
      // Omitted for the default so an older server, which rejects unknown keys
      // with its strict body schema, keeps working unchanged.
      ...(delivery === CONTROLLED_NODE_TICKET_DELIVERY.BROWSER ? {} : { delivery }),
      ...(withRemoteDesktop ? { withRemoteDesktop: true } : {}),
    }),
  });
  const ticket = normalizeTicket(res, expectedOwnerUserId);
  if (normalizeControlledNodeAbiProfile(ticket.abiProfile) !== requestedAbiProfile) {
    throw new Error('invalid_ticket_response');
  }
  return ticket;
}

/**
 * Bootstrap page URL that consumes a minted ticket from the URL hash fragment.
 * The page performs the authenticated download without buffering in the SPA.
 */
export function buildControlledNodeBootstrapUrl(ticket: string, abiProfile?: ControlledNodeAbiProfile): string {
  const profile = normalizeControlledNodeAbiProfile(abiProfile);
  if (!profile) throw new Error('invalid_abi_profile');
  const suffix = profile === CONTROLLED_NODE_ABI_MODERN ? ''
    : `&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${encodeURIComponent(profile)}`;
  return `${getApiBaseUrl()}${ENROLL_V2_BOOTSTRAP_PATH}#ticket=${encodeURIComponent(ticket)}${suffix}`;
}

/**
 * Mint the one-line install command for a platform.
 *
 * Solves the same deadlock as the remote link, for the case where the target
 * has a terminal but no browser — a headless Linux box, or a Windows machine
 * reached over RDP where pasting a URL into a browser is more work than pasting
 * a line into a shell. The command is long-lived and admits unlimited
 * downloads over its 10-year lifetime, because it is meant to be kept and
 * reused as machines are set up.
 */
export async function mintControlledNodeInstallCommand(
  selection: ControlledNodeArtifactSelection,
  hostServerId?: string,
  teamId?: string,
  options?: { withRemoteDesktop?: boolean },
): Promise<{ command: string; installCode?: string; expiresAt: number; ticketId: string }> {
  const minted = await mintControlledNodeExecutableTicket(
    selection, hostServerId, CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND, teamId, options,
  );
  if (!minted.installCommand) throw new Error('install_command_unsupported');
  if (minted.expiresAt === null) throw new Error('invalid_ticket_response');
  return {
    command: minted.installCommand,
    ...(minted.installCode ? { installCode: minted.installCode } : {}),
    expiresAt: minted.expiresAt,
    ticketId: minted.ticketId,
  };
}

/**
 * Mint a long-lived link the operator can open ON the machine being enrolled.
 *
 * This exists to break a genuine deadlock: installing on a remote machine
 * otherwise means downloading the binary here and transferring it there with
 * some other remote tool — which is the tool you are trying to install. The
 * ticket rides in the URL fragment, so it is never sent to the server as part
 * of the request line and never lands in access logs or Referer headers.
 */
export async function mintControlledNodeRemoteInstallLink(
  selection: ControlledNodeArtifactSelection,
  hostServerId?: string,
  teamId?: string,
  options?: { withRemoteDesktop?: boolean },
): Promise<{ url: string; expiresAt: number | null; ticketId: string }> {
  const withRemoteDesktop = selection.os === CONTROLLED_NODE_OS_LINUX
    && selection.arch === CONTROLLED_NODE_ARCH_X64
    && options?.withRemoteDesktop === true;
  const minted = withRemoteDesktop
    ? await mintControlledNodeExecutableTicket(
      selection, hostServerId, CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK, teamId, { withRemoteDesktop: true },
    )
    : await mintControlledNodeExecutableTicket(
      selection, hostServerId, CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK, teamId,
    );
  return {
    url: buildControlledNodeBootstrapUrl(minted.ticket, minted.abiProfile),
    expiresAt: minted.expiresAt,
    ticketId: minted.ticketId,
  };
}

const REMOTE_LINK_TEAM_STATUS_VALUES = new Set<string>(
  Object.values(CONTROLLED_NODE_REMOTE_LINK_TEAM_STATUS),
);

function isRemoteLinkMetadata(value: unknown): value is ControlledNodeRemoteLinkMetadata {
  return isRecord(value)
    && typeof value.ticketId === 'string'
    && typeof value.os === 'string'
    && typeof value.arch === 'string'
    && typeof value.abiProfile === 'string'
    && (value.withRemoteDesktop === undefined || typeof value.withRemoteDesktop === 'boolean')
    && (value.hostServerId === null || typeof value.hostServerId === 'string')
    && (value.targetTeamId === null || typeof value.targetTeamId === 'string')
    && (value.teamName === null || typeof value.teamName === 'string')
    && typeof value.teamStatus === 'string'
    && REMOTE_LINK_TEAM_STATUS_VALUES.has(value.teamStatus)
    && typeof value.createdAt === 'number';
}

export async function listControlledNodeRemoteInstallLinks(
  hostServerId?: string,
): Promise<ControlledNodeRemoteLinkMetadata[]> {
  const query = hostServerId?.trim()
    ? `?hostServerId=${encodeURIComponent(hostServerId.trim())}`
    : '';
  const response = await apiFetch<unknown>(`${CONTROLLED_NODE_REMOTE_LINKS_PATH}${query}`, { method: 'GET' });
  if (!isRecord(response) || !Array.isArray(response.links)) {
    throw new Error('invalid_ticket_response');
  }
  return response.links.filter(isRemoteLinkMetadata) as ControlledNodeRemoteLinkMetadata[];
}

export type { ControlledNodeRemoteLinkMetadata, ControlledNodeRemoteLinkTeamStatus };

/** Explicitly revoke the stable remote link for one owner/artifact/host binding or specific ticketId. */
export async function revokeControlledNodeRemoteInstallLink(
  selection: ControlledNodeArtifactSelection,
  hostServerId?: string,
  teamId?: string,
  ticketId?: string,
  options?: { withRemoteDesktop?: boolean },
): Promise<boolean> {
  if (!isCanonicalControlledNodePair(selection.os, selection.arch, selection.abiProfile)) {
    throw new Error('controlled_node_non_canonical_pair');
  }
  const trimmedTicketId = ticketId?.trim() || undefined;
  const trimmedTeamId = teamId?.trim() || undefined;
  const withRemoteDesktop = selection.os === CONTROLLED_NODE_OS_LINUX
    && selection.arch === CONTROLLED_NODE_ARCH_X64
    && options?.withRemoteDesktop === true;
  const response = await apiFetch<unknown>(ENROLL_V2_TICKET_PATH, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      trimmedTicketId
        ? {
          version: 2,
          os: selection.os,
          arch: selection.arch,
          ...(selection.abiProfile && selection.abiProfile !== CONTROLLED_NODE_ABI_MODERN
            ? { [CONTROLLED_NODE_ABI_PROFILE_FIELD]: selection.abiProfile } : {}),
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
          ...(hostServerId ? { hostServerId } : {}),
          ...(withRemoteDesktop ? { withRemoteDesktop: true } : {}),
          ticketId: trimmedTicketId,
        }
        : {
          version: 2,
          os: selection.os,
          arch: selection.arch,
          ...(selection.abiProfile && selection.abiProfile !== CONTROLLED_NODE_ABI_MODERN
            ? { [CONTROLLED_NODE_ABI_PROFILE_FIELD]: selection.abiProfile } : {}),
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
          ...(hostServerId ? { hostServerId } : {}),
          ...(trimmedTeamId ? { teamId: trimmedTeamId } : {}),
          ...(withRemoteDesktop ? { withRemoteDesktop: true } : {}),
        },
    ),
  });
  if (!isRecord(response) || typeof response.revoked !== 'boolean') {
    throw new Error('invalid_ticket_response');
  }
  return response.revoked;
}
