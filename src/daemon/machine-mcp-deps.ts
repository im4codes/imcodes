// Production wiring for the FULL-node machine MCP tools (list_machines /
// exec_remote). The stdio MCP process has no ServerLink; it relays through the
// daemon's own bound credential (~/.imcodes/server.json) using the source-side
// machine-exec-client. Name→serverId resolution is FAIL-CLOSED: an unknown,
// ambiguous or exec-disabled target returns a typed shared MCP error. DB-backed
// Canonical nodeId resolves first; deprecated noncanonical ref_name resolution
// remains explicit and ambiguity-fail-closed. `online` is advisory and MUST NOT block dispatch; each target route performs
// the authoritative live-socket check. All I/O is injectable so the resolution
// logic is unit-testable without disk or network.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import {
  AUTHORITY_DENIAL_HEADER,
  OWNER_MACHINE_AUTHORITY_TYPE,
  PERMISSION_DENIED_REASON,
  SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON,
  SHARED_MACHINE_AUTHORITY_HEADER,
  SHARED_MACHINE_AUTHORITY_INVALID_REASON,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../shared/shared-machine-authority.js';
import type { RefreshSharedMachineAuthorityFn, RefreshSharedMachineAuthorityResult } from './shared-machine-authority.js';
import { MACHINE_DENIAL_REASON, machineActionForComputerUseTool, machineActionRequiresExecute } from '../../shared/machine-access-policy.js';
import {
  classifyMachineControlMode,
  extractMachineKvmFeatures,
} from '../../shared/controlled-node-capabilities.js';
import { NODE_ROLE, defaultRemoteExecShellForOs, type MachineExecHttpReason } from '../../shared/remote-exec.js';
import {
  COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH,
  COMPUTER_USE_UNLOCK_SCREEN_TOOL,
  DEFAULT_UI_TREE_BLOCKLIST_APPS,
  normalizeUiTreeBlocklistApps,
  parseStoredUiTreeBlocklistPref,
  type ComputerUseHttpReason,
  type UiTreeBlocklistAction,
} from '../../shared/computer-use.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { FS_GENERIC_ERROR_CODES } from '../../shared/fs-error-codes.js';
import { FILE_PATH_HANDLE_ERROR } from '../../shared/transport/file-transfer.js';
import {
  classifyAuthorityDenial,
  formatAllowlistedDiagnosticCode,
  formatRemoteControlGuidanceMessage,
  formatTurnAuthorityInvalidationMessage,
  execRemote as clientExecRemote,
  execRemoteList as clientExecRemoteList,
  execRemoteStop as clientExecRemoteStop,
  listMachines as clientListMachines,
  MachineControlPlaneError,
  type AuthorityDenialClassification,
} from './machine-exec-client.js';
import { computerUseCall as clientComputerUseCall } from './computer-use-client.js';
import { fetchFileFromMachine as clientFetchFileFromMachine, sendFileToMachine as clientSendFileToMachine } from './machine-file-client.js';
import {
  listMachineGroups as clientListMachineGroups,
  renameControlledMachine as clientRenameControlledMachine,
  setControlledMachineRemark as clientSetControlledMachineRemark,
  setMachineGroupMembership as clientSetMachineGroupMembership,
} from './controlled-node-manage-client.js';
import {
  closePortForward as clientClosePortForward,
  listPortForwards as clientListPortForwards,
  openPortForward as clientOpenPortForward,
} from './port-forward-client.js';
import { PORT_FORWARD_ERRORS, type PortForwardErrorCode } from '../../shared/port-forward.js';
import { runComputerUseTool } from '../node/computer-use-runner.js';
import type { SessionResourceOwnerIdentity } from '../../shared/session-resource-lifecycle.js';
import type {
  ComputerUseToolResult,
  ListMachineGroupsToolResult,
  MachineExecListToolResult,
  MachineExecStopToolResult,
  MachineExecToolResult,
  MachineFileToolResult,
  MachineGroupMembershipToolResult,
  MachineSummaryForTool,
  MachineToolDeps,
  RenameMachineToolResult,
  SetMachineRemarkToolResult,
  UiTreeBlocklistGetToolResult,
  UiTreeBlocklistSetToolResult,
} from './memory-mcp-tools.js';
import { classifyMachineTarget, isLocalComputerUseAlias, LOCAL_COMPUTER_USE_TARGETS } from '../../shared/machine-reference.js';
import type { MachineListItem } from './machine-exec-client.js';

export interface DaemonCredential {
  serverUrl: string;
  serverId: string;
  token: string;
}

/** Read the daemon's own bound credential; null when unbound/unreadable. */
export async function loadDaemonCredential(
  options?: { homeDir?: string; env?: Record<string, string | undefined> },
): Promise<DaemonCredential | null> {
  const env = options?.env ?? process.env;
  const explicitHome = options?.homeDir !== undefined && options.homeDir.trim()
    ? options.homeDir
    : env.IMCODES_HOME !== undefined && env.IMCODES_HOME.trim()
      ? env.IMCODES_HOME
      : '';
  const homeDir = explicitHome || resolveImcodesHome({
    env: env as NodeJS.ProcessEnv,
  });
  try {
    const raw = await readFile(join(homeDir, 'server.json'), 'utf8');
    const parsed = JSON.parse(raw) as Partial<{ serverId: string; token: string; workerUrl: string; serverUrl: string }>;
    const serverUrl = (parsed.workerUrl ?? parsed.serverUrl ?? '').trim();
    const serverId = (parsed.serverId ?? '').trim();
    const token = (parsed.token ?? '').trim();
    if (!serverId || !token || !serverUrl) return null;
    return { serverUrl, serverId, token };
  } catch {
    return null;
  }
}

export interface DaemonMachineToolDepsOverrides {
  loadCredential?: () => Promise<DaemonCredential | null>;
  listMachines?: typeof clientListMachines;
  execRemote?: typeof clientExecRemote;
  execRemoteList?: typeof clientExecRemoteList;
  execRemoteStop?: typeof clientExecRemoteStop;
  sendFileToMachine?: typeof clientSendFileToMachine;
  fetchFileFromMachine?: typeof clientFetchFileFromMachine;
  computerUseCall?: typeof clientComputerUseCall;
  openPortForward?: typeof clientOpenPortForward;
  listPortForwards?: typeof clientListPortForwards;
  closePortForward?: typeof clientClosePortForward;
  renameControlledMachine?: typeof clientRenameControlledMachine;
  setControlledMachineRemark?: typeof clientSetControlledMachineRemark;
  listMachineGroups?: typeof clientListMachineGroups;
  setMachineGroupMembership?: typeof clientSetMachineGroupMembership;
  localComputerUseCall?: (input: { tool: Parameters<NonNullable<MachineToolDeps['computerUseCall']>>[0]['tool']; arguments?: Record<string, unknown>; timeoutMs?: number; signal?: AbortSignal; uiTreeBlocklist?: string[] }) => Promise<ComputerUseToolResult> | ComputerUseToolResult;
  fetch?: typeof globalThis.fetch;
  resourceOwner?: SessionResourceOwnerIdentity | null;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  participantTurnRequired?: () => Promise<boolean>;
  isOwnerTurnAuthority?: () => Promise<boolean>;
}

function isOwnerMachineAuthorityToken(token: string | null): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { type?: unknown };
    return payload?.type === OWNER_MACHINE_AUTHORITY_TYPE;
  } catch {
    return false;
  }
}

function isLocalComputerUseTarget(machine: string, creds: DaemonCredential | null): boolean {
  return isLocalComputerUseAlias(machine) || Boolean(creds?.serverId && machine === creds.serverId);
}

function matchingMachines(all: readonly MachineListItem[], machine: string): MachineListItem[] {
  const target = classifyMachineTarget(machine);
  if (!target) return [];
  return target.kind === 'node_id'
    ? all.filter((candidate) => candidate.nodeId === target.value)
    : all.filter((candidate) => candidate.refName === target.value);
}

function matchingManagementMachines(all: readonly MachineListItem[], machine: string): MachineListItem[] {
  const trimmed = machine.trim();
  if (!trimmed) return [];
  const target = classifyMachineTarget(trimmed);
  if (target?.kind === 'node_id') {
    return all.filter((candidate) => candidate.nodeId === target.value);
  }
  const serverIdNeedle = target ? target.value : trimmed;
  const byServerId = all.filter((candidate) => candidate.serverId === serverIdNeedle);
  if (byServerId.length > 0) return byServerId;
  return target ? all.filter((candidate) => candidate.refName === target.value) : [];
}

/** Translate the server's route-level denial into the stable MCP vocabulary. */
function machineDispatchFailureReason(
  reason: MachineExecHttpReason | ComputerUseHttpReason | undefined,
  httpStatus?: number,
): MCPErrorReason {
  if (httpStatus === 429 || (reason as string | undefined) === 'rate_limited') {
    return MCP_ERROR_REASONS.RATE_LIMITED;
  }
  if (httpStatus !== undefined && httpStatus >= 500) {
    return MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
  }
  if (
    reason === 'target_unavailable'
    || (reason as string | undefined) === 'daemon_offline'
    || (reason as string | undefined) === MCP_ERROR_REASONS.EXEC_OFFLINE
  ) {
    return MCP_ERROR_REASONS.EXEC_OFFLINE;
  }
  if (reason === 'exec_disabled') return MCP_ERROR_REASONS.EXEC_DISABLED;
  if (
    reason === 'target_forbidden'
    || (reason as string | undefined) === PERMISSION_DENIED_REASON
    || (reason as string | undefined) === SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON
    || (reason as string | undefined) === MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST
    || (reason as string | undefined) === MACHINE_DENIAL_REASON.EXECUTE_NOT_GRANTED
    || (reason as string | undefined) === MACHINE_DENIAL_REASON.NO_ACCESS
  ) {
    return MCP_ERROR_REASONS.SCOPE_FORBIDDEN;
  }
  if (reason === 'scoped_auth' || (reason as string | undefined) === TURN_AUTHORITY_INVALIDATED_REASON) {
    return MCP_ERROR_REASONS.IDENTITY_REJECTED;
  }
  if (reason === FS_GENERIC_ERROR_CODES.INVALID_REQUEST) return MCP_ERROR_REASONS.VALIDATION_FAILED;
  return MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
}

export const UI_TREE_BLOCKLIST_CACHE_TTL_MS = 15_000;
const UI_TREE_BLOCKLIST_FETCH_TIMEOUT_MS = 2_500;

export function uiTreeBlocklistCacheKey(creds: Pick<DaemonCredential, 'serverUrl' | 'serverId'>): string {
  return `${creds.serverUrl}|${creds.serverId}`;
}

export interface UiTreeBlocklistSetOptions {
  expectedGeneration?: number;
  revision?: number;
  writeSeq?: number;
}

export interface UiTreeBlocklistResolver {
  (signal?: AbortSignal): Promise<string[]>;
  getGeneration: (key: string) => number;
  nextWriteSeq: (key: string) => number;
  set: (key: string, apps: readonly string[], options?: number | UiTreeBlocklistSetOptions) => string[];
  invalidate: (key?: string) => void;
}

function parseUiTreeBlocklistRevision(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
}

export function createUiTreeBlocklistResolver(
  load: () => Promise<DaemonCredential | null>,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  now: () => number = Date.now,
): UiTreeBlocklistResolver {
  let cache: { key: string; apps: string[]; expiresAt: number } | null = null;
  const generations = new Map<string, number>();
  const revisions = new Map<string, number>();
  const issuedWriteSeqs = new Map<string, number>();
  const appliedWriteSeqs = new Map<string, number>();
  const getGeneration = (key: string): number => generations.get(key) ?? 0;
  const bumpGeneration = (key: string): number => {
    const next = getGeneration(key) + 1;
    generations.set(key, next);
    return next;
  };
  const currentFor = (key: string): string[] => (
    cache && cache.key === key ? [...cache.apps] : [...DEFAULT_UI_TREE_BLOCKLIST_APPS]
  );
  const resolve = (async (signal?: AbortSignal): Promise<string[]> => {
    const creds = await load().catch(() => null);
    if (!creds) return [...DEFAULT_UI_TREE_BLOCKLIST_APPS];
    const cacheKey = uiTreeBlocklistCacheKey(creds);
    const ts = now();
    if (cache && cache.key === cacheKey && ts < cache.expiresAt) {
      return [...cache.apps];
    }
    const readGen = getGeneration(cacheKey);
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), UI_TREE_BLOCKLIST_FETCH_TIMEOUT_MS);
    try {
      const base = creds.serverUrl.replace(/\/+$/u, '');
      const res = await fetchImpl(`${base}${COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH}`, {
        method: 'GET',
        headers: daemonServerAuthHeaders(creds),
        signal: controller.signal,
      });
      if (!res.ok) {
        if (getGeneration(cacheKey) !== readGen) return currentFor(cacheKey);
        const fallback = [...DEFAULT_UI_TREE_BLOCKLIST_APPS];
        cache = { key: cacheKey, apps: fallback, expiresAt: now() + UI_TREE_BLOCKLIST_CACHE_TTL_MS };
        return fallback;
      }
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const rev = parseUiTreeBlocklistRevision(data?.revision);
      const apps = parseStoredUiTreeBlocklistPref(data);
      return resolve.set(cacheKey, apps, {
        expectedGeneration: readGen,
        ...(rev !== undefined ? { revision: rev } : {}),
      });
    } catch {
      if (getGeneration(cacheKey) !== readGen) return currentFor(cacheKey);
      const fallback = [...DEFAULT_UI_TREE_BLOCKLIST_APPS];
      cache = { key: cacheKey, apps: fallback, expiresAt: now() + UI_TREE_BLOCKLIST_CACHE_TTL_MS };
      return fallback;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
    }
  }) as UiTreeBlocklistResolver;
  resolve.getGeneration = getGeneration;
  resolve.nextWriteSeq = (key: string): number => {
    const next = (issuedWriteSeqs.get(key) ?? 0) + 1;
    issuedWriteSeqs.set(key, next);
    return next;
  };
  resolve.set = (key: string, apps: readonly string[], options?: number | UiTreeBlocklistSetOptions): string[] => {
    const opts: UiTreeBlocklistSetOptions = typeof options === 'number'
      ? { expectedGeneration: options }
      : (options ?? {});
    const genChanged = opts.expectedGeneration !== undefined && getGeneration(key) !== opts.expectedGeneration;
    if (opts.revision !== undefined) {
      const prevRev = revisions.get(key);
      if (prevRev !== undefined && opts.revision < prevRev) {
        return currentFor(key);
      }
      if (genChanged && (prevRev === undefined || opts.revision === prevRev)) {
        return currentFor(key);
      }
      revisions.set(key, opts.revision);
    } else {
      if (genChanged) {
        return currentFor(key);
      }
      if (opts.writeSeq !== undefined) {
        const prevAppliedSeq = appliedWriteSeqs.get(key) ?? 0;
        if (opts.writeSeq < prevAppliedSeq) {
          return currentFor(key);
        }
      }
    }
    if (opts.writeSeq !== undefined) {
      const prevAppliedSeq = appliedWriteSeqs.get(key) ?? 0;
      if (opts.writeSeq > prevAppliedSeq) appliedWriteSeqs.set(key, opts.writeSeq);
    }
    bumpGeneration(key);
    const normalized = normalizeUiTreeBlocklistApps([...apps]);
    cache = {
      key,
      apps: normalized,
      expiresAt: now() + UI_TREE_BLOCKLIST_CACHE_TTL_MS,
    };
    return [...normalized];
  };
  resolve.invalidate = (key?: string) => {
    if (key) {
      bumpGeneration(key);
      if (cache?.key === key) cache = null;
      return;
    }
    if (cache) bumpGeneration(cache.key);
    for (const existingKey of generations.keys()) bumpGeneration(existingKey);
    cache = null;
  };
  return resolve;
}

async function defaultLocalComputerUseCall(input: { tool: Parameters<NonNullable<MachineToolDeps['computerUseCall']>>[0]['tool']; arguments?: Record<string, unknown>; timeoutMs?: number; signal?: AbortSignal; resourceOwner?: SessionResourceOwnerIdentity; uiTreeBlocklist?: string[] }): Promise<ComputerUseToolResult> {
  if (input.tool === COMPUTER_USE_UNLOCK_SCREEN_TOOL) {
    return {
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      error: 'unlock_screen cannot target machine=local; pass an authorized controlled nodeId instead',
    };
  }
  if (input.signal?.aborted) return { outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, error: 'computer use call aborted' };
  const result = await runComputerUseTool({
    correlationId: `local-${randomBytes(12).toString('hex')}`,
    tool: input.tool,
    ...(input.arguments ? { arguments: input.arguments } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.resourceOwner ? { resourceOwner: input.resourceOwner } : {}),
    ...(input.uiTreeBlocklist !== undefined ? { uiTreeBlocklist: input.uiTreeBlocklist } : {}),
  }, {
    ...(input.signal ? { signal: input.signal } : {}),
  });
  return { outcome: result.ok ? 'completed' : 'tool_error', result };
}

function portForwardFailureReason(reason: PortForwardErrorCode): MCPErrorReason {
  switch (reason) {
    case PORT_FORWARD_ERRORS.EXEC_DISABLED:
      return MCP_ERROR_REASONS.EXEC_DISABLED;
    case PORT_FORWARD_ERRORS.TARGET_FORBIDDEN:
      return MCP_ERROR_REASONS.SCOPE_FORBIDDEN;
    case PORT_FORWARD_ERRORS.SCOPED_AUTH:
    case TURN_AUTHORITY_INVALIDATED_REASON as PortForwardErrorCode:
      return MCP_ERROR_REASONS.IDENTITY_REJECTED;
    case PORT_FORWARD_ERRORS.RATE_LIMITED:
    case PORT_FORWARD_ERRORS.LIMIT_EXCEEDED:
      return MCP_ERROR_REASONS.RATE_LIMITED;
    case PORT_FORWARD_ERRORS.NODE_NOT_FOUND:
      return MCP_ERROR_REASONS.MACHINE_NOT_FOUND;
    case PORT_FORWARD_ERRORS.NODE_AMBIGUOUS:
      return MCP_ERROR_REASONS.MACHINE_AMBIGUOUS;
    case PORT_FORWARD_ERRORS.NODE_OFFLINE:
      return MCP_ERROR_REASONS.EXEC_OFFLINE;
    case PORT_FORWARD_ERRORS.INVALID_REQUEST:
      return MCP_ERROR_REASONS.VALIDATION_FAILED;
    case PORT_FORWARD_ERRORS.LISTEN_PORT_IN_USE:
    case PORT_FORWARD_ERRORS.TARGET_UNSUPPORTED:
    case PORT_FORWARD_ERRORS.P2P_FAILED:
    case PORT_FORWARD_ERRORS.TIMEOUT:
    case PORT_FORWARD_ERRORS.TUNNEL_NOT_FOUND:
      return MCP_ERROR_REASONS.TARGET_UNAVAILABLE;
    default:
      return MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
  }
}

/** Build the FULL-node machine tool deps from the daemon's own credential. */
export function createDaemonMachineToolDeps(overrides: DaemonMachineToolDepsOverrides = {}): MachineToolDeps {
  const load = overrides.loadCredential ?? loadDaemonCredential;
  const list = overrides.listMachines ?? clientListMachines;
  const exec = overrides.execRemote ?? clientExecRemote;
  const execList = overrides.execRemoteList ?? clientExecRemoteList;
  const execStop = overrides.execRemoteStop ?? clientExecRemoteStop;
  const computerUse = overrides.computerUseCall ?? clientComputerUseCall;
  const sendFile = overrides.sendFileToMachine ?? clientSendFileToMachine;
  const fetchFile = overrides.fetchFileFromMachine ?? clientFetchFileFromMachine;
  const pfOpen = overrides.openPortForward ?? clientOpenPortForward;
  const pfList = overrides.listPortForwards ?? clientListPortForwards;
  const pfClose = overrides.closePortForward ?? clientClosePortForward;
  const renameClient = overrides.renameControlledMachine ?? clientRenameControlledMachine;
  const remarkClient = overrides.setControlledMachineRemark ?? clientSetControlledMachineRemark;
  const listGroupsClient = overrides.listMachineGroups ?? clientListMachineGroups;
  const setMembershipClient = overrides.setMachineGroupMembership ?? clientSetMachineGroupMembership;
  const resolveUiTreeBlocklist = createUiTreeBlocklistResolver(load, overrides.fetch ?? globalThis.fetch);
  const localComputerUse = overrides.localComputerUseCall ?? (async (input) => {
    const uiTreeBlocklist = input.tool === COMPUTER_USE_UNLOCK_SCREEN_TOOL
      ? undefined
      : await resolveUiTreeBlocklist(input.signal);
    return defaultLocalComputerUseCall({
      ...input,
      ...(uiTreeBlocklist !== undefined ? { uiTreeBlocklist } : {}),
    });
  });
  const resourceOwner = overrides.resourceOwner ?? undefined;
  const loadSharedMachineAuthority = overrides.loadSharedMachineAuthority ?? (async () => null);

  const listWithAuthority = async (
    creds: DaemonCredential,
    includeOffline: boolean,
    sharedMachineAuthority: string | null,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof list>>> => {
    const machines = await list({
      serverUrl: creds.serverUrl,
      sourceServerId: creds.serverId,
      sourceToken: creds.token,
      ...(sharedMachineAuthority ? { sharedMachineAuthority } : {}),
      ...(includeOffline ? { includeOffline: true } : {}),
      ...(signal ? { signal } : {}),
    });
    return machines;
  };

  const resolveRetryAuthority = async (usedToken: string | null): Promise<RefreshSharedMachineAuthorityResult> => {
    if (!usedToken) return { retry: false };
    if (overrides.refreshSharedMachineAuthority) {
      return overrides.refreshSharedMachineAuthority(usedToken);
    }
    const freshToken = await loadSharedMachineAuthority();
    if (freshToken && freshToken !== usedToken) return { retry: true, authority: freshToken };
    return { retry: false };
  };

  const isConfirmed403ControlPlaneError = (err: unknown): err is MachineControlPlaneError => (
    err instanceof MachineControlPlaneError
    && err.kind === 'http_status'
    && err.details?.status === 403
    && classifyAuthorityDenial(err) === 'confirmed_turn_invalidation'
  );

  const isConfirmed403DispatchInvalidation = (res: {
    outcome: string;
    reason?: string;
    httpStatus?: number;
    authorityInvalidated?: boolean;
  }): boolean => (
    res.outcome === 'not_dispatched'
    && res.httpStatus === 403
    && res.authorityInvalidated === true
  );

  const isConfirmed403PortForwardInvalidation = (res: {
    ok: boolean;
    httpStatus?: number;
    authorityInvalidated?: boolean;
    authorityClassification?: AuthorityDenialClassification;
    diagnosticCode?: string;
  }): boolean => (
    !res.ok
    && res.httpStatus === 403
    && res.authorityInvalidated === true
    && res.authorityClassification !== 'none'
  );

  const listWithActiveAuthority = async (
    creds: DaemonCredential,
    includeOffline: boolean,
    signal?: AbortSignal,
  ): Promise<{ machines: Awaited<ReturnType<typeof list>>; sharedMachineAuthority: string | null }> => {
    if (signal?.aborted) {
      throw new MachineControlPlaneError('transport', 'machines API request aborted');
    }
    // Read the private turn context before discovery. A participant turn whose
    // authority hand-off is unavailable must fail here rather than listing the
    // owner's devices and later falling back to an owner-authored action.
    const sharedMachineAuthority = await loadSharedMachineAuthority();
    if (signal?.aborted) {
      throw new MachineControlPlaneError('transport', 'machines API request aborted');
    }
    try {
      return {
        machines: await listWithAuthority(creds, includeOffline, sharedMachineAuthority, signal),
        sharedMachineAuthority,
      };
    } catch (err) {
      if (!signal?.aborted && isConfirmed403ControlPlaneError(err)) {
        const retry = await resolveRetryAuthority(sharedMachineAuthority);
        if (!signal?.aborted && retry.retry) {
          return {
            machines: await listWithAuthority(creds, includeOffline, retry.authority, signal),
            sharedMachineAuthority: retry.authority,
          };
        }
      }
      throw err;
    }
  };

  const toSummary = (m: Awaited<ReturnType<typeof clientListMachines>>[number]): MachineSummaryForTool => {
    const controlMode = classifyMachineControlMode(m.capabilities);
    const kvmFeatures = extractMachineKvmFeatures(m.capabilities);
    return {
      name: m.nodeId,
      displayName: m.displayName,
      ...(m.os ? { os: m.os } : {}),
      online: m.online,
      execEnabled: m.execEnabled,
      // /api/machines returns only controlled nodes by definition; publish the
      // literal role the spec/output-schema require.
      role: NODE_ROLE.CONTROLLED,
      ...(controlMode ? { controlMode } : {}),
      ...(kvmFeatures.length > 0 ? { kvmFeatures } : {}),
      ...(Array.isArray(m.teamIds) && m.teamIds.length > 0 ? { teamIds: m.teamIds } : {}),
      ...(Array.isArray(m.teamNames) && m.teamNames.length > 0 ? { teamNames: m.teamNames } : {}),
      ...(Array.isArray(m.externalMcpGroups) && m.externalMcpGroups.length > 0 ? { externalMcpGroups: m.externalMcpGroups } : {}),
    };
  };

  const formatControlPlaneFailure = (
    err: MachineControlPlaneError,
    options?: { postDispatch?: boolean },
  ): string => {
    const classification = classifyAuthorityDenial(err);
    const code = formatAllowlistedDiagnosticCode(err.details) ?? err.kind;
    return formatRemoteControlGuidanceMessage(`machine control plane: ${code}`, {
      reason: err.details?.serverReason,
      error: err.details?.serverError,
      status: err.details?.status,
      kind: err.kind,
      classification,
      postDispatch: options?.postDispatch,
    });
  };

  const formatDispatchRefusalError = (
    httpReason: string | undefined,
    authorityInvalidated?: boolean,
    httpStatus?: number,
  ): string => {
    const label = httpReason ?? (authorityInvalidated ? TURN_AUTHORITY_INVALIDATED_REASON : 'unknown');
    const prefix = httpStatus !== undefined
      ? `machine dispatch refused: ${label} (HTTP ${httpStatus})`
      : `machine dispatch refused: ${label}`;
    if (httpStatus === 403 && (authorityInvalidated || httpReason === TURN_AUTHORITY_INVALIDATED_REASON)) {
      return formatTurnAuthorityInvalidationMessage(prefix, {
        classification: 'confirmed_turn_invalidation',
        postDispatch: false,
      });
    }
    if (httpReason === 'scoped_auth' && httpStatus === 403) {
      return formatTurnAuthorityInvalidationMessage(prefix, {
        classification: 'possible_turn_invalidation',
        postDispatch: false,
      });
    }
    return formatRemoteControlGuidanceMessage(prefix, {
      reason: httpReason === 'scoped_auth' && httpStatus === 401 ? 'unauthorized' : httpReason,
      status: httpStatus,
      postDispatch: false,
    });
  };

  const formatPortForwardFailure = (res: {
    reason: PortForwardErrorCode | string;
    error: string;
    authorityInvalidated?: boolean;
    httpStatus?: number;
    authorityClassification?: AuthorityDenialClassification;
    diagnosticCode?: string;
  }) => {
    const classification: AuthorityDenialClassification = res.authorityClassification ?? (
      res.httpStatus === 403
        ? (res.authorityInvalidated || res.reason === TURN_AUTHORITY_INVALIDATED_REASON
            ? 'confirmed_turn_invalidation'
            : res.reason === PORT_FORWARD_ERRORS.SCOPED_AUTH
              ? 'possible_turn_invalidation'
              : 'none')
        : 'none'
    );
    const derivedError = res.diagnosticCode
      ?? (res.error.includes(SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON)
        ? SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON
        : res.error.includes(MACHINE_DENIAL_REASON.EXEC_DISABLED)
          ? MACHINE_DENIAL_REASON.EXEC_DISABLED
          : undefined);
    const baseError = `[${res.reason}] ${res.error}`;
    return {
      ok: false as const,
      reason: portForwardFailureReason(res.reason as PortForwardErrorCode),
      error: formatRemoteControlGuidanceMessage(baseError, {
        reason: res.reason,
        error: derivedError,
        status: res.httpStatus,
        classification,
        postDispatch: false,
      }),
    };
  };

  const resolveFileTarget = async (machine: string): Promise<
    | { ok: true; creds: DaemonCredential; targetServerId: string; sharedMachineAuthority: string | null }
    | { ok: false; result: MachineFileToolResult }
  > => {
    const creds = await load();
    if (!creds) return { ok: false, result: { ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED, error: 'daemon is not bound to a server' } };
    let all: Awaited<ReturnType<typeof list>>;
    let sharedMachineAuthority: string | null;
    try {
      ({ machines: all, sharedMachineAuthority } = await listWithActiveAuthority(creds, true));
    } catch (err) {
      const reason = err instanceof MachineControlPlaneError && err.kind === 'unbound'
        ? MCP_ERROR_REASONS.FEATURE_DISABLED
        : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
      const error = err instanceof MachineControlPlaneError
        ? formatControlPlaneFailure(err, { postDispatch: false })
        : formatRemoteControlGuidanceMessage('machine control plane unavailable', { kind: 'transport' });
      return { ok: false, result: { ok: false, reason, error } };
    }
    const matches = matchingMachines(all, machine);
    if (matches.length === 0) return { ok: false, result: { ok: false, reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND, error: `no controllable machine named "${machine}"` } };
    if (matches.length > 1) return { ok: false, result: { ok: false, reason: MCP_ERROR_REASONS.MACHINE_AMBIGUOUS, error: `more than one machine named "${machine}"` } };
    const target = matches[0]!;
    if (!target.execEnabled) {
      return {
        ok: false,
        result: {
          ok: false,
          reason: MCP_ERROR_REASONS.EXEC_DISABLED,
          error: formatRemoteControlGuidanceMessage(`machine control is disabled for "${machine}"`, { reason: 'exec_disabled' }),
        },
      };
    }
    return { ok: true, creds, targetServerId: target.serverId, sharedMachineAuthority };
  };

  const fileFailure = (err: unknown): MachineFileToolResult => {
    if (err instanceof MachineControlPlaneError) {
      const code = formatAllowlistedDiagnosticCode(err.details);
      if (err.message === 'daemon_offline' || code === 'daemon_offline' || code === 'target_unavailable') {
        return {
          ok: false,
          reason: MCP_ERROR_REASONS.EXEC_OFFLINE,
          error: formatRemoteControlGuidanceMessage('machine is offline', { reason: 'daemon_offline' }),
        };
      }
      if (err.message === 'exec_disabled' || code === 'exec_disabled') {
        return {
          ok: false,
          reason: MCP_ERROR_REASONS.EXEC_DISABLED,
          error: formatRemoteControlGuidanceMessage('machine control is disabled', { reason: 'exec_disabled' }),
        };
      }
      const classification = classifyAuthorityDenial(err);
      if (classification !== 'none') {
        return {
          ok: false,
          reason: classification === 'confirmed_turn_invalidation'
            ? MCP_ERROR_REASONS.IDENTITY_REJECTED
            : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
          error: formatTurnAuthorityInvalidationMessage(err.message, {
            classification,
            postDispatch: true,
          }),
        };
      }
      const validationErrors = new Set([
        FS_GENERIC_ERROR_CODES.INVALID_REQUEST,
        FILE_PATH_HANDLE_ERROR.INVALID_PATH,
        FILE_PATH_HANDLE_ERROR.NOT_FOUND,
        FILE_PATH_HANDLE_ERROR.FORBIDDEN_PATH,
        FILE_PATH_HANDLE_ERROR.NOT_REGULAR_FILE,
        FILE_PATH_HANDLE_ERROR.FILE_TOO_LARGE,
        'source file is unavailable', 'source must be a regular file',
        'source path is forbidden', 'source file is too large', 'destination already exists',
        'destination must be a regular file path', 'destination directory is unavailable or forbidden',
      ]);
      if (err.kind === 'malformed' || validationErrors.has(err.message)) {
        return { ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED, error: err.message };
      }
      const policyDeniedCodes = new Set<string>([
        'target_forbidden',
        PERMISSION_DENIED_REASON,
        SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON,
        MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST,
        MACHINE_DENIAL_REASON.EXECUTE_NOT_GRANTED,
        MACHINE_DENIAL_REASON.NO_ACCESS,
        'relay_denied',
      ]);
      if (
        (code && policyDeniedCodes.has(code))
        || err.details?.serverReason && policyDeniedCodes.has(err.details.serverReason)
        || err.details?.serverError && policyDeniedCodes.has(err.details.serverError)
      ) {
        return {
          ok: false,
          reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
          error: formatRemoteControlGuidanceMessage(err.message, {
            reason: err.details?.serverReason ?? code,
            error: err.details?.serverError,
            status: err.details?.status,
            postDispatch: true,
          }),
        };
      }
      return {
        ok: false,
        reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
        error: formatRemoteControlGuidanceMessage(err.message, {
          reason: err.details?.serverReason ?? code,
          error: err.details?.serverError,
          status: err.details?.status,
          kind: err.kind,
          postDispatch: true,
        }),
      };
    }
    return {
      ok: false,
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      error: formatRemoteControlGuidanceMessage('machine file transfer failed', { kind: 'transport' }),
    };
  };

  const resolveExecTarget = async (machine: string): Promise<
    | { ok: true; creds: DaemonCredential; target: MachineListItem; sharedMachineAuthority: string | null }
    | { ok: false; reason: MCPErrorReason; error: string }
  > => {
    const creds = await load();
    if (!creds) return { ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED, error: 'daemon is not bound to a server' };
    let all: Awaited<ReturnType<typeof list>>;
    let sharedMachineAuthority: string | null;
    try {
      ({ machines: all, sharedMachineAuthority } = await listWithActiveAuthority(creds, true));
    } catch (err) {
      if (err instanceof MachineControlPlaneError) {
        const reason = err.kind === 'unbound' ? MCP_ERROR_REASONS.FEATURE_DISABLED : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
        return { ok: false, reason, error: formatControlPlaneFailure(err) };
      }
      throw err;
    }
    const matches = matchingMachines(all, machine);
    if (matches.length === 0) return { ok: false, reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND, error: `no controllable machine named "${machine}"` };
    if (matches.length > 1) return { ok: false, reason: MCP_ERROR_REASONS.MACHINE_AMBIGUOUS, error: `more than one machine named "${machine}"` };
    const target = matches[0]!;
    if (!target.execEnabled) {
      return {
        ok: false,
        reason: MCP_ERROR_REASONS.EXEC_DISABLED,
        error: formatRemoteControlGuidanceMessage(`remote exec is disabled for "${machine}"`, { reason: 'exec_disabled' }),
      };
    }
    return { ok: true, creds, target, sharedMachineAuthority };
  };

  return {
    // Both failure kinds propagate as `MachineControlPlaneError` so the tool
    // surface maps them consistently with the exec path: `unbound` →
    // FEATURE_DISABLED, a real control-plane failure (transport/http/malformed) →
    // CONTROL_PLANE_UNAVAILABLE — never a silent empty "no machines" list.
    async listMachines({ includeOffline, signal }): Promise<MachineSummaryForTool[]> {
      if (signal?.aborted) throw new MachineControlPlaneError('transport', 'machines API request aborted');
      const creds = await load();
      if (!creds) throw new MachineControlPlaneError('unbound', 'daemon is not bound to a server');
      const { machines } = await listWithActiveAuthority(creds, includeOffline === true, signal);
      return machines.map(toSummary);
    },

    async execRemote({ machine, command, resolveCommand, shell, timeoutMs, signal, onOutput }): Promise<MachineExecToolResult> {
      const resolved = await resolveExecTarget(machine);
      if (!resolved.ok) return { outcome: 'not_dispatched', reason: resolved.reason, error: resolved.error };
      const { creds, target, sharedMachineAuthority } = resolved;
      const resolvedShell = shell ?? defaultRemoteExecShellForOs(target.os);
      const resolvedCommand = resolveCommand ? resolveCommand(resolvedShell) : command;
      const runExec = (authority: string | null) => exec({
        serverUrl: creds.serverUrl,
        sourceServerId: creds.serverId,
        sourceToken: creds.token,
        ...(authority ? { sharedMachineAuthority: authority } : {}),
        targetServerId: target.serverId,
        command: resolvedCommand,
        shell: resolvedShell,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(signal ? { signal } : {}),
        ...(onOutput ? { onOutput } : {}),
      });
      let remote = await runExec(sharedMachineAuthority);
      if (isConfirmed403DispatchInvalidation(remote)) {
        const retry = await resolveRetryAuthority(sharedMachineAuthority);
        if (retry.retry) {
          remote = await runExec(retry.authority);
        }
      }
      const { reason: httpReason, authorityInvalidated, httpStatus, ...result } = remote;
      return result.outcome === 'not_dispatched'
        ? {
            ...result,
            reason: machineDispatchFailureReason(httpReason, httpStatus),
            error: formatDispatchRefusalError(httpReason, authorityInvalidated, httpStatus),
          }
        : result;
    },

    async execRemoteList({ machine, signal }): Promise<MachineExecListToolResult> {
      const resolved = await resolveExecTarget(machine);
      if (!resolved.ok) return resolved;
      const { creds, target, sharedMachineAuthority } = resolved;
      const runList = (authority: string | null) => execList({
        serverUrl: creds.serverUrl,
        sourceServerId: creds.serverId,
        sourceToken: creds.token,
        ...(authority ? { sharedMachineAuthority: authority } : {}),
        targetServerId: target.serverId,
        ...(signal ? { signal } : {}),
      });
      let res = await runList(sharedMachineAuthority);
      if (!res.ok && res.httpStatus === 403 && res.authorityInvalidated) {
        const retry = await resolveRetryAuthority(sharedMachineAuthority);
        if (retry.retry) res = await runList(retry.authority);
      }
      if (!res.ok) {
        return {
          ok: false,
          reason: machineDispatchFailureReason(res.reason === 'rate_limited' ? undefined : res.reason, res.httpStatus),
          error: res.error,
        };
      }
      return {
        ok: true,
        workloads: res.workloads,
        ...(res.liveScopeCount !== undefined ? { liveScopeCount: res.liveScopeCount } : {}),
        ...(res.maxLiveScopes !== undefined ? { maxLiveScopes: res.maxLiveScopes } : {}),
        ...(res.sliceMemoryBytes !== undefined ? { sliceMemoryBytes: res.sliceMemoryBytes } : {}),
        ...(res.hostTotalRamBytes !== undefined ? { hostTotalRamBytes: res.hostTotalRamBytes } : {}),
        ...(res.hostAvailableRamBytes !== undefined ? { hostAvailableRamBytes: res.hostAvailableRamBytes } : {}),
      };
    },

    async execRemoteStop({ machine, workload, all, signal }): Promise<MachineExecStopToolResult> {
      const resolved = await resolveExecTarget(machine);
      if (!resolved.ok) return resolved;
      const { creds, target, sharedMachineAuthority } = resolved;
      const runStop = (authority: string | null) => execStop({
        serverUrl: creds.serverUrl,
        sourceServerId: creds.serverId,
        sourceToken: creds.token,
        ...(authority ? { sharedMachineAuthority: authority } : {}),
        targetServerId: target.serverId,
        ...(workload !== undefined ? { workload } : {}),
        ...(all !== undefined ? { all } : {}),
        ...(signal ? { signal } : {}),
      });
      let res = await runStop(sharedMachineAuthority);
      if (!res.ok && res.httpStatus === 403 && res.authorityInvalidated) {
        const retry = await resolveRetryAuthority(sharedMachineAuthority);
        if (retry.retry) res = await runStop(retry.authority);
      }
      if (!res.ok) {
        return {
          ok: false,
          reason: machineDispatchFailureReason(res.reason === 'rate_limited' ? undefined : res.reason, res.httpStatus),
          error: res.error,
        };
      }
      return { ok: true, stopped: res.stopped, notFound: res.notFound };
    },

    async sendFileToMachine({ machine, sourcePath, signal }): Promise<MachineFileToolResult> {
      const resolved = await resolveFileTarget(machine);
      if (!resolved.ok) return resolved.result;
      const runSend = (authority: string | null) => sendFile({
        serverUrl: resolved.creds.serverUrl,
        sourceServerId: resolved.creds.serverId,
        sourceToken: resolved.creds.token,
        ...(authority ? { sharedMachineAuthority: authority } : {}),
        targetServerId: resolved.targetServerId,
        sourcePath,
        ...(signal ? { signal } : {}),
      });
      try {
        const result = await runSend(resolved.sharedMachineAuthority);
        return { ok: true, ...result };
      } catch (err) {
        if (isConfirmed403ControlPlaneError(err)) {
          const retry = await resolveRetryAuthority(resolved.sharedMachineAuthority);
          if (retry.retry) {
            try {
              const retryResult = await runSend(retry.authority);
              return { ok: true, ...retryResult };
            } catch (retryErr) {
              return fileFailure(retryErr);
            }
          }
        }
        return fileFailure(err);
      }
    },

    async fetchFileFromMachine({ machine, sourcePath, destinationPath, overwrite, signal }): Promise<MachineFileToolResult> {
      const resolved = await resolveFileTarget(machine);
      if (!resolved.ok) return resolved.result;
      const runFetch = (authority: string | null) => fetchFile({
        serverUrl: resolved.creds.serverUrl,
        sourceServerId: resolved.creds.serverId,
        sourceToken: resolved.creds.token,
        ...(authority ? { sharedMachineAuthority: authority } : {}),
        targetServerId: resolved.targetServerId,
        sourcePath,
        destinationPath,
        ...(overwrite !== undefined ? { overwrite } : {}),
        ...(signal ? { signal } : {}),
      });
      try {
        const result = await runFetch(resolved.sharedMachineAuthority);
        return { ok: true, ...result };
      } catch (err) {
        if (isConfirmed403ControlPlaneError(err)) {
          const retry = await resolveRetryAuthority(resolved.sharedMachineAuthority);
          if (retry.retry) {
            try {
              const retryResult = await runFetch(retry.authority);
              return { ok: true, ...retryResult };
            } catch (retryErr) {
              return fileFailure(retryErr);
            }
          }
        }
        return fileFailure(err);
      }
    },

    async resolveComputerUseTargets({ machines, signal }) {
      const makeAbortedPreflight = (machine: string, creds: DaemonCredential | null) => ({
        machine,
        canonicalKey: isLocalComputerUseTarget(machine, creds) && creds?.serverId
          ? `server:${creds.serverId}`
          : isLocalComputerUseTarget(machine, creds)
            ? `local:${LOCAL_COMPUTER_USE_TARGETS[0]}`
            : `unresolved:${machine}`,
        preflightError: {
          outcome: 'not_dispatched' as const,
          reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
          error: 'computer use call aborted',
        },
      });
      if (signal?.aborted) {
        return machines.map((machine) => makeAbortedPreflight(machine, null));
      }
      const creds = await load();
      if (signal?.aborted) {
        return machines.map((machine) => makeAbortedPreflight(machine, creds));
      }
      const sharedMachineAuthority = await loadSharedMachineAuthority();
      if (signal?.aborted) {
        return machines.map((machine) => makeAbortedPreflight(machine, creds));
      }
      const participantTurn = await (async () => {
        if (!overrides.participantTurnRequired) return false;
        try {
          return (await overrides.participantTurnRequired()) === true;
        } catch {
          return true;
        }
      })();
      if (signal?.aborted) {
        return machines.map((machine) => makeAbortedPreflight(machine, creds));
      }
      const isOwnerTurn = overrides.isOwnerTurnAuthority
        ? await (async () => {
            try {
              return (await overrides.isOwnerTurnAuthority!()) === true;
            } catch {
              return false;
            }
          })()
        : isOwnerMachineAuthorityToken(sharedMachineAuthority);
      if (signal?.aborted) {
        return machines.map((machine) => makeAbortedPreflight(machine, creds));
      }
      const allowLocalByAuthority = !sharedMachineAuthority || isOwnerTurn;

      const localCanonicalKey = () => (
        creds?.serverId ? `server:${creds.serverId}` : `local:${LOCAL_COMPUTER_USE_TARGETS[0]}`
      );

      const allLocalAllowed = allowLocalByAuthority && !participantTurn
        && machines.every((m) => isLocalComputerUseTarget(m, creds));
      if (allLocalAllowed) {
        return machines.map((machine) => ({
          machine,
          canonicalKey: localCanonicalKey(),
          ...(creds?.serverId ? { pinnedServerId: creds.serverId } : {}),
        }));
      }

      if (!creds) {
        return machines.map((machine) => {
          if (isLocalComputerUseTarget(machine, null) && allowLocalByAuthority && !participantTurn) {
            return { machine, canonicalKey: `local:${LOCAL_COMPUTER_USE_TARGETS[0]}` };
          }
          return {
            machine,
            canonicalKey: `unresolved:${machine}`,
            preflightError: {
              outcome: 'not_dispatched' as const,
              reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
              error: 'daemon is not bound to a server',
            },
          };
        });
      }

      let activeAuthority = sharedMachineAuthority;
      let all: Awaited<ReturnType<typeof list>> | null = null;
      let listFailure: { reason: MCPErrorReason; error: string } | null = null;
      try {
        all = await listWithAuthority(creds, true, activeAuthority, signal);
      } catch (err) {
        if (signal?.aborted) {
          listFailure = { reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, error: 'computer use call aborted' };
        } else if (isConfirmed403ControlPlaneError(err)) {
          const retry = await resolveRetryAuthority(activeAuthority);
          if (signal?.aborted) {
            listFailure = { reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, error: 'computer use call aborted' };
          } else if (retry.retry) {
            activeAuthority = retry.authority;
            try {
              all = await listWithAuthority(creds, true, retry.authority, signal);
            } catch (retryErr) {
              if (signal?.aborted) {
                listFailure = { reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, error: 'computer use call aborted' };
              } else if (retryErr instanceof MachineControlPlaneError) {
                const reason = retryErr.kind === 'unbound' ? MCP_ERROR_REASONS.FEATURE_DISABLED : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
                listFailure = { reason, error: formatControlPlaneFailure(retryErr) };
              } else {
                throw retryErr;
              }
            }
          } else {
            const reason = err.kind === 'unbound' ? MCP_ERROR_REASONS.FEATURE_DISABLED : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
            listFailure = { reason, error: formatControlPlaneFailure(err) };
          }
        } else if (err instanceof MachineControlPlaneError) {
          const reason = err.kind === 'unbound' ? MCP_ERROR_REASONS.FEATURE_DISABLED : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
          listFailure = { reason, error: formatControlPlaneFailure(err) };
        } else {
          throw err;
        }
      }

      return machines.map((machine) => {
        if (isLocalComputerUseTarget(machine, creds) && allowLocalByAuthority && !participantTurn) {
          return {
            machine,
            canonicalKey: `server:${creds.serverId}`,
            pinnedServerId: creds.serverId,
          };
        }
        if (listFailure || !all) {
          return {
            machine,
            canonicalKey: isLocalComputerUseTarget(machine, creds) ? `server:${creds.serverId}` : `unresolved:${machine}`,
            preflightError: {
              outcome: 'not_dispatched' as const,
              reason: listFailure?.reason ?? MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
              error: listFailure?.error ?? 'machine list unavailable',
            },
          };
        }
        const matches = isLocalComputerUseTarget(machine, creds)
          ? all.filter((candidate) => candidate.serverId === creds.serverId)
          : matchingMachines(all, machine);
        if (matches.length === 0) {
          return {
            machine,
            canonicalKey: isLocalComputerUseTarget(machine, creds) ? `server:${creds.serverId}` : `unresolved:${machine}`,
            preflightError: {
              outcome: 'not_dispatched' as const,
              reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND,
              error: `no controllable machine named "${machine}"`,
            },
          };
        }
        if (matches.length > 1) {
          return {
            machine,
            canonicalKey: `unresolved:${machine}`,
            preflightError: {
              outcome: 'not_dispatched' as const,
              reason: MCP_ERROR_REASONS.MACHINE_AMBIGUOUS,
              error: `more than one machine named "${machine}"`,
            },
          };
        }
        const target = matches[0]!;
        return {
          machine,
          canonicalKey: `server:${target.serverId}`,
          pinnedServerId: target.serverId,
        };
      });
    },

    async computerUseCall({ machine, pinnedServerId, tool, arguments: args, timeoutMs, signal }) {
      const abortedResult = () => ({
        outcome: 'not_dispatched' as const,
        reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
        error: 'computer use call aborted',
      });
      if (signal?.aborted) return abortedResult();
      const creds = await load();
      if (signal?.aborted) return abortedResult();
      // Resolve the private turn context before classifying any target as
      // local. A participant turn executes inside the owner's daemon, so
      // local/localhost/self/this/sourceServerId would otherwise bypass the
      // server boundary that re-reads the current session/project share role,
      // expiry and revocation state. A required context that cannot be loaded
      // throws here and MUST NOT degrade into an owner-authored local call.
      const sharedMachineAuthority = await loadSharedMachineAuthority();
      if (signal?.aborted) return abortedResult();
      const participantTurn = await (async () => {
        if (!overrides.participantTurnRequired) return false;
        try {
          return (await overrides.participantTurnRequired()) === true;
        } catch {
          return true;
        }
      })();
      if (signal?.aborted) return abortedResult();
      // Owner local tools remain local (even when an owner-turn tree grant is active).
      // A participant turn or non-owner authority NEVER falls back to the owner's local backend.
      const isOwnerTurn = overrides.isOwnerTurnAuthority
        ? await (async () => {
            try {
              return (await overrides.isOwnerTurnAuthority!()) === true;
            } catch {
              return false;
            }
          })()
        : isOwnerMachineAuthorityToken(sharedMachineAuthority);
      if (signal?.aborted) return abortedResult();
      const allowLocalByAuthority = !sharedMachineAuthority || isOwnerTurn;
      const targetIsSelfServer = Boolean(creds?.serverId && pinnedServerId === creds.serverId);
      if ((isLocalComputerUseTarget(machine, creds) || targetIsSelfServer) && tool === COMPUTER_USE_UNLOCK_SCREEN_TOOL) {
        return {
          outcome: 'not_dispatched',
          reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
          error: 'unlock_screen cannot target machine=local or the host itself; pass an authorized controlled nodeId instead',
        };
      }
      if ((isLocalComputerUseTarget(machine, creds) || targetIsSelfServer) && allowLocalByAuthority && !participantTurn) {
        return localComputerUse({
          tool,
          ...(args ? { arguments: args } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(signal ? { signal } : {}),
          ...(resourceOwner ? { resourceOwner } : {}),
        });
      }
      if (!creds) return { outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.FEATURE_DISABLED, error: 'daemon is not bound to a server' };
      let activeAuthority = sharedMachineAuthority;
      let all: Awaited<ReturnType<typeof list>>;
      try {
        all = await listWithAuthority(creds, true, activeAuthority, signal);
      } catch (err) {
        if (signal?.aborted) return abortedResult();
        if (isConfirmed403ControlPlaneError(err)) {
          const retry = await resolveRetryAuthority(activeAuthority);
          if (signal?.aborted) return abortedResult();
          if (retry.retry) {
            activeAuthority = retry.authority;
            try {
              all = await listWithAuthority(creds, true, retry.authority, signal);
            } catch (retryErr) {
              if (signal?.aborted) return abortedResult();
              if (retryErr instanceof MachineControlPlaneError) {
                const reason = retryErr.kind === 'unbound' ? MCP_ERROR_REASONS.FEATURE_DISABLED : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
                return { outcome: 'not_dispatched', reason, error: formatControlPlaneFailure(retryErr) };
              }
              throw retryErr;
            }
          } else {
            const reason = err.kind === 'unbound' ? MCP_ERROR_REASONS.FEATURE_DISABLED : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
            return { outcome: 'not_dispatched', reason, error: formatControlPlaneFailure(err) };
          }
        } else if (err instanceof MachineControlPlaneError) {
          const reason = err.kind === 'unbound' ? MCP_ERROR_REASONS.FEATURE_DISABLED : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
          return { outcome: 'not_dispatched', reason, error: formatControlPlaneFailure(err) };
        } else {
          throw err;
        }
      }
      if (signal?.aborted) return abortedResult();
      const matches = pinnedServerId
        ? all.filter((candidate) => candidate.serverId === pinnedServerId)
        : isLocalComputerUseTarget(machine, creds)
          ? all.filter((candidate) => candidate.serverId === creds.serverId)
          : matchingMachines(all, machine);
      if (matches.length === 0) return { outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND, error: `no controllable machine named "${machine}"` };
      if (matches.length > 1) return { outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.MACHINE_AMBIGUOUS, error: `more than one machine named "${machine}"` };
      const target = matches[0]!;
      if (machineActionRequiresExecute(machineActionForComputerUseTool(tool)) && !target.execEnabled) {
        return {
          outcome: 'not_dispatched',
          reason: MCP_ERROR_REASONS.EXEC_DISABLED,
          error: formatRemoteControlGuidanceMessage(`machine control is disabled for "${machine}"`, { reason: 'exec_disabled' }),
        };
      }
      const runComputerUse = (authority: string | null) => computerUse({
        serverUrl: creds.serverUrl,
        sourceServerId: creds.serverId,
        sourceToken: creds.token,
        ...(authority ? { sharedMachineAuthority: authority } : {}),
        targetServerId: target.serverId,
        tool,
        ...(args ? { arguments: args } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(signal ? { signal } : {}),
        ...(resourceOwner ? { resourceOwner } : {}),
      });
      let remote = await runComputerUse(activeAuthority);
      if (!signal?.aborted && isConfirmed403DispatchInvalidation(remote)) {
        const retry = await resolveRetryAuthority(activeAuthority);
        if (!signal?.aborted && retry.retry) {
          remote = await runComputerUse(retry.authority);
        }
      }
      const { reason: httpReason, authorityInvalidated, httpStatus, ...result } = remote;
      return result.outcome === 'not_dispatched'
        ? {
            ...result,
            reason: machineDispatchFailureReason(httpReason, httpStatus),
            error: formatDispatchRefusalError(httpReason, authorityInvalidated, httpStatus),
          }
        : result;
    },

    async portForwardOpen(input) {
      const creds = await load();
      if (!creds) return { ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED, error: 'daemon is not bound to a server' };
      const sharedMachineAuthority = await loadSharedMachineAuthority();
      const runOpen = (authority: string | null) => pfOpen({
        serverUrl: creds.serverUrl,
        sourceServerId: creds.serverId,
        sourceToken: creds.token,
        ...(authority ? { sharedMachineAuthority: authority } : {}),
        ...input,
      });
      let res = await runOpen(sharedMachineAuthority);
      if (isConfirmed403PortForwardInvalidation(res)) {
        const retry = await resolveRetryAuthority(sharedMachineAuthority);
        if (retry.retry) res = await runOpen(retry.authority);
      }
      if (!res.ok) {
        return formatPortForwardFailure(res);
      }
      return { ok: true, tunnel: res.tunnel };
    },

    async portForwardList(input) {
      const creds = await load();
      if (!creds) return { ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED, error: 'daemon is not bound to a server' };
      const sharedMachineAuthority = await loadSharedMachineAuthority();
      const runList = (authority: string | null) => pfList({
        serverUrl: creds.serverUrl,
        sourceServerId: creds.serverId,
        sourceToken: creds.token,
        ...(authority ? { sharedMachineAuthority: authority } : {}),
        ...(input?.node ? { node: input.node } : {}),
        ...(input?.signal ? { signal: input.signal } : {}),
      });
      let res = await runList(sharedMachineAuthority);
      if (isConfirmed403PortForwardInvalidation(res)) {
        const retry = await resolveRetryAuthority(sharedMachineAuthority);
        if (retry.retry) res = await runList(retry.authority);
      }
      if (!res.ok) {
        return formatPortForwardFailure(res);
      }
      return { ok: true, tunnels: res.tunnels };
    },

    async portForwardClose(input) {
      const creds = await load();
      if (!creds) return { ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED, error: 'daemon is not bound to a server' };
      const sharedMachineAuthority = await loadSharedMachineAuthority();
      const runClose = (authority: string | null) => pfClose({
        serverUrl: creds.serverUrl,
        sourceServerId: creds.serverId,
        sourceToken: creds.token,
        ...(authority ? { sharedMachineAuthority: authority } : {}),
        ...(input.tunnelId ? { tunnelId: input.tunnelId } : {}),
        ...(input.all ? { all: input.all } : {}),
        ...(input.node ? { node: input.node } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      let res = await runClose(sharedMachineAuthority);
      if (isConfirmed403PortForwardInvalidation(res)) {
        const retry = await resolveRetryAuthority(sharedMachineAuthority);
        if (retry.retry) res = await runClose(retry.authority);
      }
      if (!res.ok) {
        return formatPortForwardFailure(res);
      }
      return { ok: true, closedCount: res.closedCount, closedTunnelIds: res.closedTunnelIds };
    },

    ...(() => {
      const managementError = (err: MachineControlPlaneError): { ok: false; reason: MCPErrorReason; error: string } => {
        if (err.kind === 'unbound') {
          return { ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED, error: 'daemon is not bound to a server' };
        }
        const classification = classifyAuthorityDenial(err);
        if (classification !== 'none') {
          return {
            ok: false,
            reason: classification === 'confirmed_turn_invalidation'
              ? MCP_ERROR_REASONS.IDENTITY_REJECTED
              : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
            error: formatTurnAuthorityInvalidationMessage(err.message, {
              classification,
              postDispatch: false,
            }),
          };
        }
        const status = err.details?.status;
        const serverReason = err.details?.serverReason;
        const serverError = err.details?.serverError;
        if (status === 404 || serverReason === 'not_found' || serverError === 'not_found') {
          return { ok: false, reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND, error: err.message };
        }
        if (status === 429 || serverReason === 'rate_limited' || serverError === 'rate_limited') {
          return { ok: false, reason: MCP_ERROR_REASONS.RATE_LIMITED, error: err.message };
        }
        const validationCodes = new Set(['invalid_display_name', 'invalid_remark', 'invalid_body', 'desk_required']);
        if (err.kind === 'malformed' || status === 400 || (serverReason && validationCodes.has(serverReason)) || (serverError && validationCodes.has(serverError))) {
          return { ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED, error: err.message };
        }
        const policyDeniedCodes = new Set([
          'controlled_node_forbidden',
          'shared_participant_forbidden',
          SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON,
          SHARED_MACHINE_AUTHORITY_INVALID_REASON,
          MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST,
          'desk_membership_required',
          'daemon_token_route_not_allowed',
          PERMISSION_DENIED_REASON,
          'target_forbidden',
          'forbidden',
          'unauthorized',
        ]);
        if (
          status === 401
          || status === 403
          || (serverReason && policyDeniedCodes.has(serverReason))
          || (serverError && policyDeniedCodes.has(serverError))
        ) {
          return { ok: false, reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN, error: formatControlPlaneFailure(err, { postDispatch: false }) };
        }
        return {
          ok: false,
          reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
          error: formatControlPlaneFailure(err, { postDispatch: false }),
        };
      };

      const runWithAuthorityRetry = async <T>(
        authority: string | null,
        fn: (auth: string | null) => Promise<T>,
      ): Promise<{ value: T; authority: string | null }> => {
        try {
          return { value: await fn(authority), authority };
        } catch (err) {
          if (isConfirmed403ControlPlaneError(err)) {
            const retry = await resolveRetryAuthority(authority);
            if (retry.retry) {
              return { value: await fn(retry.authority), authority: retry.authority };
            }
          }
          throw err;
        }
      };

      const resolveManagedTarget = async (machine: string): Promise<
        | { ok: true; creds: DaemonCredential; target: MachineListItem; authority: string | null }
        | { ok: false; failure: { ok: false; reason: MCPErrorReason; error: string } }
      > => {
        const creds = await load();
        if (!creds) {
          return { ok: false, failure: { ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED, error: 'daemon is not bound to a server' } };
        }
        try {
          const { machines, sharedMachineAuthority } = await listWithActiveAuthority(creds, true);
          const matches = matchingManagementMachines(machines, machine);
          if (matches.length === 0) {
            return { ok: false, failure: { ok: false, reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND, error: `no controllable machine named "${machine}"` } };
          }
          if (matches.length > 1) {
            return { ok: false, failure: { ok: false, reason: MCP_ERROR_REASONS.MACHINE_AMBIGUOUS, error: `more than one machine named "${machine}"` } };
          }
          return { ok: true, creds, target: matches[0]!, authority: sharedMachineAuthority };
        } catch (err) {
          if (err instanceof MachineControlPlaneError) {
            return { ok: false, failure: managementError(err) };
          }
          throw err;
        }
      };

      const findTargetGroupName = (target: MachineListItem, teamId: string): string | undefined => {
        if (!target.teamIds || !target.teamNames || target.teamIds.length !== target.teamNames.length) return undefined;
        const idx = target.teamIds.indexOf(teamId);
        return idx >= 0 ? target.teamNames[idx] : undefined;
      };

      const collectGroupCandidates = (
        visibleGroups: ReadonlyArray<{ id: string; name: string }>,
        target: MachineListItem,
        includeBound: boolean,
      ): Map<string, { id: string; name: string }> => {
        const candidates = new Map<string, { id: string; name: string }>();
        for (const g of visibleGroups) {
          candidates.set(g.id, { id: g.id, name: g.name });
        }
        if (
          includeBound
          && target.teamIds
          && target.teamNames
          && target.teamIds.length === target.teamNames.length
        ) {
          for (let i = 0; i < target.teamIds.length; i += 1) {
            const id = target.teamIds[i];
            const name = target.teamNames[i];
            if (id && name !== undefined && !candidates.has(id)) {
              candidates.set(id, { id, name });
            }
          }
        }
        return candidates;
      };

      const changeGroupMembership = async (
        input: { machine: string; teamId?: string; groupName?: string },
        member: boolean,
      ): Promise<MachineGroupMembershipToolResult> => {
        const resolved = await resolveManagedTarget(input.machine);
        if (!resolved.ok) return resolved.failure;
        const { creds, target } = resolved;
        let authority = resolved.authority;
        const requestedTeamId = input.teamId?.trim() || undefined;
        const requestedGroupName = input.groupName?.trim() || undefined;
        if (!requestedTeamId && !requestedGroupName) {
          return { ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED, error: 'either teamId or groupName is required' };
        }

        let teamId = requestedTeamId;
        let groupName: string | undefined = requestedTeamId ? findTargetGroupName(target, requestedTeamId) : undefined;

        if (requestedGroupName) {
          let groups;
          try {
            const listed = await runWithAuthorityRetry(authority, (auth) => listGroupsClient({
              serverUrl: creds.serverUrl,
              sourceServerId: creds.serverId,
              sourceToken: creds.token,
              ...(auth ? { sharedMachineAuthority: auth } : {}),
            }));
            groups = listed.value;
            authority = listed.authority;
          } catch (err) {
            if (err instanceof MachineControlPlaneError) return managementError(err);
            throw err;
          }

          const candidates = collectGroupCandidates(groups, target, !member);

          if (teamId) {
            const byId = candidates.get(teamId);
            if (!byId) {
              return {
                ok: false,
                reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
                error: `teamId "${teamId}" could not be verified against groupName "${requestedGroupName}"`,
              };
            }
            if (byId.name !== requestedGroupName) {
              return {
                ok: false,
                reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
                error: `teamId "${teamId}" belongs to "${byId.name}", not "${requestedGroupName}"`,
              };
            }
            groupName = byId.name;
          } else {
            const matches = [...candidates.values()].filter((g) => g.name === requestedGroupName);
            if (matches.length === 0) {
              return { ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED, error: `machine group "${requestedGroupName}" not found` };
            }
            if (matches.length > 1) {
              return { ok: false, reason: MCP_ERROR_REASONS.VALIDATION_FAILED, error: `multiple machine groups named "${requestedGroupName}"; specify teamId` };
            }
            teamId = matches[0]!.id;
            groupName = matches[0]!.name;
          }
        } else if (teamId && !groupName) {
          try {
            const listed = await runWithAuthorityRetry(authority, (auth) => listGroupsClient({
              serverUrl: creds.serverUrl,
              sourceServerId: creds.serverId,
              sourceToken: creds.token,
              ...(auth ? { sharedMachineAuthority: auth } : {}),
            }));
            authority = listed.authority;
            groupName = listed.value.find((g) => g.id === teamId)?.name;
          } catch (err) {
            if (err instanceof MachineControlPlaneError) {
              // On removal with explicit teamId, only abort on authority/control-plane failure if
              // it is not simply absent from GET /api/team; still return hard auth denials.
              const mapped = managementError(err);
              if (mapped.reason !== MCP_ERROR_REASONS.VALIDATION_FAILED) return mapped;
            } else {
              throw err;
            }
          }
        }

        try {
          const { value } = await runWithAuthorityRetry(authority, (auth) => setMembershipClient({
            serverUrl: creds.serverUrl,
            sourceServerId: creds.serverId,
            sourceToken: creds.token,
            ...(auth ? { sharedMachineAuthority: auth } : {}),
            targetServerId: target.serverId,
            teamId: teamId!,
            member,
          }));
          return {
            ok: true,
            machine: target.nodeId,
            serverId: target.serverId,
            teamId: value.teamId,
            ...(groupName ? { groupName } : {}),
            member: value.member,
          };
        } catch (err) {
          if (err instanceof MachineControlPlaneError) return managementError(err);
          throw err;
        }
      };

      return {
        async renameMachine({ machine, displayName }): Promise<RenameMachineToolResult> {
          const resolved = await resolveManagedTarget(machine);
          if (!resolved.ok) return resolved.failure;
          const { creds, target, authority } = resolved;
          try {
            const { value } = await runWithAuthorityRetry(authority, (auth) => renameClient({
              serverUrl: creds.serverUrl,
              sourceServerId: creds.serverId,
              sourceToken: creds.token,
              ...(auth ? { sharedMachineAuthority: auth } : {}),
              targetServerId: target.serverId,
              displayName,
            }));
            return { ok: true, machine: target.nodeId, serverId: target.serverId, displayName: value.displayName };
          } catch (err) {
            if (err instanceof MachineControlPlaneError) return managementError(err);
            throw err;
          }
        },

        async setMachineRemark({ machine, remark }): Promise<SetMachineRemarkToolResult> {
          const resolved = await resolveManagedTarget(machine);
          if (!resolved.ok) return resolved.failure;
          const { creds, target, authority } = resolved;
          try {
            const { value } = await runWithAuthorityRetry(authority, (auth) => remarkClient({
              serverUrl: creds.serverUrl,
              sourceServerId: creds.serverId,
              sourceToken: creds.token,
              ...(auth ? { sharedMachineAuthority: auth } : {}),
              targetServerId: target.serverId,
              remark,
            }));
            return { ok: true, machine: target.nodeId, serverId: target.serverId, remark: value.remark };
          } catch (err) {
            if (err instanceof MachineControlPlaneError) return managementError(err);
            throw err;
          }
        },

        async listMachineGroups(): Promise<ListMachineGroupsToolResult> {
          const creds = await load();
          if (!creds) return { ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED, error: 'daemon is not bound to a server' };
          const sharedMachineAuthority = await loadSharedMachineAuthority();
          try {
            const { value } = await runWithAuthorityRetry(sharedMachineAuthority, (auth) => listGroupsClient({
              serverUrl: creds.serverUrl,
              sourceServerId: creds.serverId,
              sourceToken: creds.token,
              ...(auth ? { sharedMachineAuthority: auth } : {}),
            }));
            return {
              ok: true,
              groups: value.map((g) => ({ id: g.id, name: g.name, role: g.role ?? 'member' })),
            };
          } catch (err) {
            if (err instanceof MachineControlPlaneError) return managementError(err);
            throw err;
          }
        },

        addMachineToGroup: (input) => changeGroupMembership(input, true),
        removeMachineFromGroup: (input) => changeGroupMembership(input, false),

        async uiTreeBlocklistGet({ signal } = {}): Promise<UiTreeBlocklistGetToolResult> {
          const creds = await load();
          if (!creds) return { ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED, error: 'daemon is not bound to a server' };
          const cacheKey = uiTreeBlocklistCacheKey(creds);
          const readGen = resolveUiTreeBlocklist.getGeneration(cacheKey);
          const fetchImpl = overrides.fetch ?? globalThis.fetch;
          const controller = new AbortController();
          const onParentAbort = () => controller.abort();
          signal?.addEventListener('abort', onParentAbort, { once: true });
          const timer = setTimeout(() => controller.abort(), UI_TREE_BLOCKLIST_FETCH_TIMEOUT_MS);
          try {
            const base = creds.serverUrl.replace(/\/+$/u, '');
            const res = await fetchImpl(`${base}${COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH}`, {
              method: 'GET',
              headers: daemonServerAuthHeaders(creds),
              signal: controller.signal,
            });
            const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
            if (!res.ok) {
              const denial = res.headers.get(AUTHORITY_DENIAL_HEADER) === TURN_AUTHORITY_INVALIDATED_REASON;
              const reason = denial
                ? MCP_ERROR_REASONS.IDENTITY_REJECTED
                : res.status === 401 || res.status === 403
                  ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
                  : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
              const errMsg = typeof data?.message === 'string'
                ? data.message
                : typeof data?.error === 'string'
                  ? data.error
                  : `HTTP ${res.status}`;
              return { ok: false, reason, error: errMsg };
            }
            const parsedApps = parseStoredUiTreeBlocklistPref(data);
            const revision = parseUiTreeBlocklistRevision(data?.revision);
            const apps = resolveUiTreeBlocklist.set(cacheKey, parsedApps, {
              expectedGeneration: readGen,
              ...(revision !== undefined ? { revision } : {}),
            });
            const defaults = Array.isArray(data?.defaults) && data.defaults.every((item) => typeof item === 'string')
              ? [...(data.defaults as string[])]
              : [...DEFAULT_UI_TREE_BLOCKLIST_APPS];
            return { ok: true, apps, defaults };
          } catch (err) {
            return {
              ok: false,
              reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
              error: err instanceof Error ? err.message : 'failed to fetch UI-tree blocklist',
            };
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onParentAbort);
          }
        },

        async uiTreeBlocklistSet({ action, apps, signal }: {
          action: UiTreeBlocklistAction;
          apps?: string[];
          signal?: AbortSignal;
        }): Promise<UiTreeBlocklistSetToolResult> {
          const participantTurn = await (async () => {
            if (!overrides.participantTurnRequired) return false;
            try {
              return (await overrides.participantTurnRequired()) === true;
            } catch {
              return true;
            }
          })();
          if (participantTurn) {
            return {
              ok: false,
              reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
              error: 'UI-tree blocklist is owner-scoped and forbidden during participant turns',
            };
          }
          const creds = await load();
          if (!creds) return { ok: false, reason: MCP_ERROR_REASONS.FEATURE_DISABLED, error: 'daemon is not bound to a server' };
          const sharedMachineAuthority = await loadSharedMachineAuthority();
          const isOwnerTurn = overrides.isOwnerTurnAuthority
            ? await (async () => {
                try {
                  return (await overrides.isOwnerTurnAuthority!()) === true;
                } catch {
                  return false;
                }
              })()
            : isOwnerMachineAuthorityToken(sharedMachineAuthority);
          if (sharedMachineAuthority && !isOwnerTurn) {
            return {
              ok: false,
              reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
              error: 'UI-tree blocklist is owner-scoped and forbidden during participant turns',
            };
          }
          const cacheKey = uiTreeBlocklistCacheKey(creds);
          const writeSeq = resolveUiTreeBlocklist.nextWriteSeq(cacheKey);
          const fetchImpl = overrides.fetch ?? globalThis.fetch;
          const controller = new AbortController();
          const onParentAbort = () => controller.abort();
          signal?.addEventListener('abort', onParentAbort, { once: true });
          const timer = setTimeout(() => controller.abort(), UI_TREE_BLOCKLIST_FETCH_TIMEOUT_MS);
          try {
            const base = creds.serverUrl.replace(/\/+$/u, '');
            const res = await fetchImpl(`${base}${COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH}`, {
              method: 'PUT',
              headers: {
                ...daemonServerAuthHeaders(creds),
                ...(sharedMachineAuthority ? { [SHARED_MACHINE_AUTHORITY_HEADER]: sharedMachineAuthority } : {}),
                'content-type': 'application/json',
              },
              body: JSON.stringify({ action, ...(apps !== undefined ? { apps } : {}) }),
              signal: controller.signal,
            });
            const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
            if (!res.ok) {
              const denial = res.headers.get(AUTHORITY_DENIAL_HEADER) === TURN_AUTHORITY_INVALIDATED_REASON;
              const reason = denial
                ? MCP_ERROR_REASONS.IDENTITY_REJECTED
                : res.status === 400
                  ? MCP_ERROR_REASONS.VALIDATION_FAILED
                  : res.status === 401 || res.status === 403
                    ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
                    : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
              const errMsg = typeof data?.message === 'string'
                ? data.message
                : typeof data?.error === 'string'
                  ? data.error
                  : `HTTP ${res.status}`;
              return { ok: false, reason, error: errMsg };
            }
            const nextApps = parseStoredUiTreeBlocklistPref(data);
            const revision = parseUiTreeBlocklistRevision(data?.revision);
            const effectiveApps = resolveUiTreeBlocklist.set(cacheKey, nextApps, {
              writeSeq,
              ...(revision !== undefined ? { revision } : {}),
            });
            const added = Array.isArray(data?.added) ? data.added.filter((item): item is string => typeof item === 'string') : [];
            const removed = Array.isArray(data?.removed) ? data.removed.filter((item): item is string => typeof item === 'string') : [];
            const defaults = Array.isArray(data?.defaults) && data.defaults.every((item) => typeof item === 'string')
              ? [...(data.defaults as string[])]
              : [...DEFAULT_UI_TREE_BLOCKLIST_APPS];
            return { ok: true, apps: effectiveApps, added, removed, defaults };
          } catch (err) {
            return {
              ok: false,
              reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
              error: err instanceof Error ? err.message : 'failed to update UI-tree blocklist',
            };
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onParentAbort);
          }
        },
      };
    })(),
  };
}
