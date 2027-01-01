/**
 * Daemon HTTP client for cross-department dispatch ledger actions (`org_units_manage`):
 *   - `dispatch_task` (per-caller auth write-before-deliver -> latest ledger/tree check -> coalesced send -> strict durable ACK)
 *   - `report_dispatch` (monotonic outcome/escalation report back to ledger; never re-dispatches)
 *   - `list_dispatches` (filtered listing enriched with department names)
 */

import { randomUUID } from 'node:crypto';
import {
  ORG_DISPATCH_API_PATH,
  ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE,
  ORG_DISPATCH_RECEIPT_FOOTER_LINE,
  ORG_DISPATCH_REPORT_ACTION,
  ORG_DISPATCH_STATUS,
  buildOrgDispatchDeliveryKey,
  buildOrgDispatchReportDeliveryKey,
  formatOrgDispatchEnvelope,
  formatOrgDispatchReportMessage,
  isOrgDispatchStatus,
  isOrgDispatchTerminalStatus,
  validateOptionalOrgDispatchId,
  validateOrgDispatchId,
  type OrgDispatchRecord,
} from '../../shared/org-dispatches.js';
import { COLLAB_SEND_OUTCOMES } from '../../shared/cross-server-collab.js';
import type { OrgUnitTreeSnapshot } from '../../shared/org-units.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import { getLocalOrgUnitsSnapshot } from './org-units-local-store.js';
import {
  createFileOrgDispatchPendingAckStore,
  type OrgDispatchPendingAckStore,
  type PendingOrgDispatchAck,
} from './org-dispatches-pending-store.js';
import {
  isSharedMachineAuthorityInvalidationResponse,
  resolveDaemonServerAuthHeaders,
  withSharedMachineAuthorityRetry,
} from './shared-machine-authority.js';
import type { OrgUnitsClientOptions } from './org-units-mcp.js';

type ToolResult = Record<string, unknown>;

const defaultPendingAckStore = createFileOrgDispatchPendingAckStore();
// Keyed by `<serverId>\0<ledgerRowId>` AFTER each caller completes independent auth & ledger write.
const inflightRowDeliveries = new Map<string, Promise<ToolResult>>();
// Secondary in-process safety net used only when BOTH local durable persist AND immediate server ACK fail.
const deliveredPendingAckFallback = new Map<string, PendingOrgDispatchAck>();
// Bounded in-process dedup cache for upward report notifications already delivered to origin.
const MAX_DELIVERED_REPORT_FINGERPRINTS = 500;
const deliveredReportFingerprints = new Set<string>();

function rememberDeliveredReportFingerprint(key: string): void {
  if (deliveredReportFingerprints.has(key)) return;
  if (deliveredReportFingerprints.size >= MAX_DELIVERED_REPORT_FINGERPRINTS) {
    const oldest = deliveredReportFingerprints.values().next().value;
    if (oldest !== undefined) deliveredReportFingerprints.delete(oldest);
  }
  deliveredReportFingerprints.add(key);
}

/** Test helper to reset in-memory upward report dedup cache. */
export function resetDeliveredOrgDispatchReportsForTests(): void {
  deliveredReportFingerprints.clear();
}

async function loadBoundEndpoint() {
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    const creds = await loadCredentials();
    if (!creds?.serverId || !creds.workerUrl || !creds.token) return null;
    return { serverId: creds.serverId, workerUrl: creds.workerUrl, token: creds.token };
  } catch {
    return null;
  }
}

async function resolveEndpoint(options: OrgUnitsClientOptions) {
  if (options.endpoint !== undefined) return options.endpoint;
  return loadBoundEndpoint();
}

function resolvePendingStore(options: OrgUnitsClientOptions): OrgDispatchPendingAckStore {
  return options.pendingAckStore ?? defaultPendingAckStore;
}

function pendingAckKey(serverId: string | undefined, rowId: string): string {
  return `${serverId ?? ''}\0${rowId}`;
}

function buildStickyUrl(
  endpoint: { serverId: string; workerUrl: string },
  method: DaemonHttpMethod,
  path: string,
): string {
  const base = endpoint.workerUrl.replace(/\/+$/, '');
  const sep = path.includes('?') ? '&' : '?';
  return daemonApiUrl(base, method, `${path}${sep}serverId=${encodeURIComponent(endpoint.serverId)}`);
}

async function orgDispatchesHttpRequest(
  method: DaemonHttpMethod,
  path: string,
  body: Record<string, unknown> | undefined,
  options: OrgUnitsClientOptions,
): Promise<ToolResult> {
  const endpoint = await resolveEndpoint(options);
  if (!endpoint?.serverId || !endpoint.workerUrl || !endpoint.token) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      message: 'org_units_manage dispatch actions require a bound daemon server credential',
    };
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const url = buildStickyUrl(endpoint, method, path);

  try {
    return await withSharedMachineAuthorityRetry<ToolResult>(options, async (authority) => {
      const authHeaders = await resolveDaemonServerAuthHeaders(
        authority !== null || options.loadSharedMachineAuthority
          ? { ...endpoint, sharedMachineAuthority: authority }
          : endpoint,
      );
      const headers: Record<string, string> = {
        ...authHeaders,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      timer.unref?.();
      try {
        const res = await fetchFn(url, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: controller.signal,
        });
        let parsed: Record<string, unknown> | null = null;
        let jsonInvalid = false;
        try {
          const raw = await res.json() as unknown;
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            parsed = raw as Record<string, unknown>;
          } else {
            jsonInvalid = true;
          }
        } catch {
          jsonInvalid = true;
        }
        if (!res.ok) {
          return {
            result: {
              status: 'error',
              reason: res.status === 400
                ? MCP_ERROR_REASONS.VALIDATION_FAILED
                : res.status === 401 || res.status === 403
                  ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
                  : MCP_ERROR_REASONS.INTERNAL_ERROR,
              ...(typeof parsed?.error === 'string' ? { errorCode: parsed.error } : {}),
              message: sanitizeMcpErrorMessage(
                typeof parsed?.message === 'string'
                  ? parsed.message
                  : (typeof parsed?.error === 'string' ? parsed.error : `HTTP ${res.status}`),
              ),
            },
            authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(res, parsed),
          };
        }
        if (jsonInvalid || !parsed) {
          return {
            result: {
              status: 'error',
              reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
              errorCode: 'org_dispatch_invalid_response',
              retryable: true,
              message: 'Server returned invalid or truncated JSON response',
            },
            authorityInvalidated: false,
          };
        }
        return {
          result: { status: 'ok', ...parsed },
          authorityInvalidated: false,
        };
      } finally {
        clearTimeout(timer);
      }
    });
  } catch (err) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
      message: sanitizeMcpErrorMessage(err instanceof Error ? err.message : String(err)),
    };
  }
}

function cleanStr(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

type SnapshotResolution =
  | { kind: 'available'; snapshot: OrgUnitTreeSnapshot }
  | { kind: 'unavailable' };

function loadMatchingLocalSnapshot(
  options: OrgUnitsClientOptions,
  serverId: string | undefined,
): SnapshotResolution {
  try {
    if (options.resolveLocalOrgUnitsSnapshot) {
      const snap = options.resolveLocalOrgUnitsSnapshot();
      if (!snap) return { kind: 'unavailable' };
      if (serverId && snap.serverId?.trim() && snap.serverId.trim() !== serverId) {
        return { kind: 'unavailable' };
      }
      return { kind: 'available', snapshot: snap };
    }
    const snap = getLocalOrgUnitsSnapshot();
    const snapServerId = snap.serverId?.trim();
    // Empty uninitialized cache (no owner serverId and version 0) is unavailable;
    // a real synced empty tree (matching serverId or version > 0) is authoritative!
    if (!snapServerId && snap.version === 0 && snap.units.length === 0) {
      return { kind: 'unavailable' };
    }
    if (serverId && snapServerId && snapServerId !== serverId) {
      return { kind: 'unavailable' };
    }
    return { kind: 'available', snapshot: snap };
  } catch {
    return { kind: 'unavailable' };
  }
}

function buildDispatchDeliveryMessage(params: {
  envelope: string;
  dispatchId: string;
  targetUnitId: string;
  title: string;
  summary?: string;
}): string {
  const baseKey = `dispatchId: ${JSON.stringify(params.dispatchId)}, targetUnitId: ${JSON.stringify(params.targetUnitId)}`;
  return [
    params.envelope,
    `Task: ${params.title}`,
    ...(params.summary ? [`Details: ${params.summary}`] : []),
    `Receipt (${ORG_DISPATCH_REPORT_ACTION}):`,
    `- Completed: dispatch={ ${baseKey}, status: "completed", resultSummary: "..." }`,
    `- Blocked (keep open): dispatch={ ${baseKey}, resultSummary: "Blocked: ..." }`,
    `- Escalation / decision needed (keep open): dispatch={ ${baseKey}, needsDecision: true, resultSummary: "Decision needed: ..." }`,
    ORG_DISPATCH_RECEIPT_FOOTER_LINE,
    ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE,
  ].join('\n');
}

function isValidDispatchRow(
  raw: unknown,
  expectedDispatchId: string,
  expectedTargetUnitId: string,
  expectedRowId?: string,
): raw is OrgDispatchRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id.trim()) return false;
  if (expectedRowId && r.id !== expectedRowId) return false;
  return r.dispatchId === expectedDispatchId
    && r.targetUnitId === expectedTargetUnitId
    && isOrgDispatchStatus(r.status);
}

function isConfirmedDeliveredOrTerminal(dispatch: OrgDispatchRecord): boolean {
  return isOrgDispatchTerminalStatus(dispatch.status)
    || (typeof dispatch.deliveredAt === 'number' && dispatch.deliveredAt > 0);
}

function resolvePairedTargetCoords(params: {
  snapshotState: SnapshotResolution;
  targetUnitId: string;
  argServerId?: string;
  argSessionKey?: string;
  rowServerId?: string | null;
  rowSessionKey?: string | null;
}): { targetServerId?: string; targetSessionKey?: string; missingUnit?: true } {
  // When an authoritative snapshot is available and the unit is absent (deleted),
  // NEVER fall back to stale coordinates from the ledger row or request args.
  if (params.snapshotState.kind === 'available') {
    const unit = params.snapshotState.snapshot.units.find((u) => u.id === params.targetUnitId);
    if (!unit) return { missingUnit: true };
    const s = cleanStr(unit.headServerId);
    const k = cleanStr(unit.headSessionKey);
    if (s && k) return { targetServerId: s, targetSessionKey: k };
    return {};
  }
  if (params.argSessionKey) {
    return {
      ...(params.argServerId ? { targetServerId: params.argServerId } : {}),
      targetSessionKey: params.argSessionKey,
    };
  }
  if (cleanStr(params.rowSessionKey)) {
    return {
      ...(cleanStr(params.rowServerId) ? { targetServerId: cleanStr(params.rowServerId) } : {}),
      targetSessionKey: cleanStr(params.rowSessionKey),
    };
  }
  return {};
}

function readPendingAckSafe(
  store: OrgDispatchPendingAckStore,
  key: string,
): { ok: true; entry: PendingOrgDispatchAck | null } | { ok: false; error: string } {
  try {
    return { ok: true, entry: store.get(key) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function safePendingSet(
  store: OrgDispatchPendingAckStore,
  key: string,
  entry: PendingOrgDispatchAck,
): void {
  store.set(key, entry);
}

function safePendingDelete(store: OrgDispatchPendingAckStore, key: string): void {
  try {
    store.delete(key);
  } catch {
    // Best-effort cleanup after server has already confirmed delivery/terminal state.
  }
}

async function fetchLatestDispatchRow(
  dispatchId: string,
  targetUnitId: string,
  expectedRowId: string,
  options: OrgUnitsClientOptions,
): Promise<{ ok: true; row: OrgDispatchRecord } | { ok: false; error: string }> {
  const qs = new URLSearchParams({ dispatchId, targetUnitId, limit: '1' });
  const res = await orgDispatchesHttpRequest('GET', `${ORG_DISPATCH_API_PATH}?${qs.toString()}`, undefined, options);
  if (res.status !== 'ok') {
    return { ok: false, error: typeof res.message === 'string' ? res.message : 'failed to verify latest dispatch state' };
  }
  if (!Array.isArray(res.dispatches)) {
    return { ok: false, error: 'latest dispatch lookup returned non-array dispatches' };
  }
  const hit = res.dispatches.find((r) => isValidDispatchRow(r, dispatchId, targetUnitId, expectedRowId));
  if (!hit) {
    return { ok: false, error: 'latest dispatch lookup did not return matching row' };
  }
  return { ok: true, row: hit };
}

async function ackDeliveredDispatch(params: {
  rowId: string;
  dispatchId: string;
  targetUnitId: string;
  targetServerId?: string;
  targetSessionKey?: string;
  envelope: string;
  deliveryStatus: string;
  options: OrgUnitsClientOptions;
  storeKey: string;
}): Promise<ToolResult> {
  const acked = await orgDispatchesHttpRequest(
    'POST',
    `${ORG_DISPATCH_API_PATH}/${encodeURIComponent(params.dispatchId)}/delivered`,
    {
      targetUnitId: params.targetUnitId,
      ...(params.targetServerId ? { targetServerId: params.targetServerId } : {}),
      ...(params.targetSessionKey ? { targetSessionKey: params.targetSessionKey } : {}),
    },
    params.options,
  );
  if (acked.status !== 'ok') {
    return {
      ...acked,
      dispatchId: params.dispatchId,
      targetUnitId: params.targetUnitId,
      envelope: params.envelope,
      deliveryStatus: 'ack_failed',
      retryable: true,
    };
  }
  // Never clear durable pending-ACK unless the server returns the EXACT matching row
  // confirmed as delivered (deliveredAt > 0) or terminal (completed/cancelled).
  if (!isValidDispatchRow(acked.dispatch, params.dispatchId, params.targetUnitId, params.rowId)
    || !isConfirmedDeliveredOrTerminal(acked.dispatch)) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
      errorCode: 'org_dispatch_invalid_response',
      dispatchId: params.dispatchId,
      targetUnitId: params.targetUnitId,
      envelope: params.envelope,
      deliveryStatus: 'ack_failed',
      retryable: true,
      message: 'ACK response missing confirmed matching dispatch record',
    };
  }
  safePendingDelete(resolvePendingStore(params.options), params.storeKey);
  deliveredPendingAckFallback.delete(params.storeKey);
  return {
    ...acked,
    dispatchId: params.dispatchId,
    targetUnitId: params.targetUnitId,
    envelope: params.envelope,
    deliveryStatus: params.deliveryStatus,
  };
}

export async function dispatchOrgTask(
  args: Record<string, unknown>,
  options: OrgUnitsClientOptions = {},
): Promise<ToolResult> {
  const rawTargetUnitId = args.targetUnitId ?? args.unitId;
  const targetUnitRes = validateOrgDispatchId(rawTargetUnitId, 'targetUnitId');
  if (!targetUnitRes.ok) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: targetUnitRes.message,
    };
  }
  const targetUnitId = targetUnitRes.value;
  const title = cleanStr(args.title) ?? cleanStr(args.name);
  if (!title) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: 'targetUnitId (or unitId) and title (or name) are required for dispatch_task',
    };
  }
  const rawDispatchId = args.dispatchId ?? `od_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const dispatchIdRes = validateOrgDispatchId(rawDispatchId, 'dispatchId');
  if (!dispatchIdRes.ok) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: dispatchIdRes.message,
    };
  }
  const dispatchId = dispatchIdRes.value;

  const endpoint = await resolveEndpoint(options);
  const currentServerId = endpoint?.serverId?.trim();
  const callerSession = cleanStr(options.callerSessionName);
  const snapshotState = loadMatchingLocalSnapshot(options, currentServerId);
  const snapshot = snapshotState.kind === 'available' ? snapshotState.snapshot : null;
  const targetUnit = snapshot?.units.find((u) => u.id === targetUnitId) ?? null;

  let resolvedFromUnitId = cleanStr(args.fromUnitId);
  if (!resolvedFromUnitId && snapshot && currentServerId && callerSession) {
    const callerHeadUnits = snapshot.units.filter(
      (u) => u.headServerId?.trim() === currentServerId && u.headSessionKey?.trim() === callerSession,
    );
    const parentMatch = targetUnit?.parentId
      ? callerHeadUnits.find((u) => u.id === targetUnit.parentId)
      : undefined;
    resolvedFromUnitId = (parentMatch ?? callerHeadUnits[0])?.id;
  }

  const fromServerId = cleanStr(args.fromServerId) ?? currentServerId;
  const fromSessionKey = cleanStr(args.fromSessionKey) ?? callerSession;
  const initialCoords = resolvePairedTargetCoords({
    snapshotState,
    targetUnitId,
    argServerId: cleanStr(args.targetServerId),
    argSessionKey: cleanStr(args.targetSessionKey),
  });
  const summary = cleanStr(args.summary) ?? cleanStr(args.identityContent);
  const taskIdRes = validateOptionalOrgDispatchId(args.taskId, 'taskId');
  if (!taskIdRes.ok) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: taskIdRes.message,
    };
  }

  const body: Record<string, unknown> = {
    dispatchId,
    targetUnitId,
    title,
    ...(resolvedFromUnitId ? { fromUnitId: resolvedFromUnitId } : {}),
    ...(fromServerId ? { fromServerId } : {}),
    ...(fromSessionKey ? { fromSessionKey } : {}),
    ...(initialCoords.targetServerId ? { targetServerId: initialCoords.targetServerId } : {}),
    ...(initialCoords.targetSessionKey ? { targetSessionKey: initialCoords.targetSessionKey } : {}),
    ...(summary ? { summary } : {}),
    ...(taskIdRes.value ? { taskId: taskIdRes.value } : {}),
  };

  // Step 1: EVERY caller independently authenticates & writes/reuses in the durable server ledger.
  const created = await orgDispatchesHttpRequest('POST', ORG_DISPATCH_API_PATH, body, options);
  if (created.status !== 'ok') return created;

  if (!isValidDispatchRow(created.dispatch, dispatchId, targetUnitId)) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
      errorCode: 'org_dispatch_invalid_response',
      retryable: true,
      message: 'Create dispatch response missing valid matching dispatch record',
    };
  }
  const dispatch = created.dispatch;
  const storeKey = pendingAckKey(currentServerId, dispatch.id);
  const pendingStore = resolvePendingStore(options);

  const envelope = formatOrgDispatchEnvelope({
    orgDispatchId: dispatch.dispatchId,
    fromUnitId: dispatch.fromUnitId ?? resolvedFromUnitId ?? null,
    toUnitId: dispatch.targetUnitId,
    title: dispatch.title,
    replyTo: dispatch.fromSessionKey ?? fromSessionKey ?? null,
    reportAction: ORG_DISPATCH_REPORT_ACTION,
  });

  // Step 2: Skip re-delivery immediately if already ACKed in ledger or terminal.
  if (isConfirmedDeliveredOrTerminal(dispatch)) {
    safePendingDelete(pendingStore, storeKey);
    deliveredPendingAckFallback.delete(storeKey);
    return {
      ...created,
      dispatchId: dispatch.dispatchId,
      targetUnitId: dispatch.targetUnitId,
      envelope,
      deliveryStatus: 'already_delivered',
    };
  }

  // Step 3: Serialize/coalesce delivery & ACK strictly by verified ledger row ID.
  const existingInflight = inflightRowDeliveries.get(storeKey);
  if (existingInflight) {
    return existingInflight;
  }

  const runDelivery = async (): Promise<ToolResult> => {
    // If a prior attempt already delivered this row and only ACK failed (durable file or
    // in-process fallback when local disk failed), replay ACK ONLY with original coordinates.
    const pendingRead = readPendingAckSafe(pendingStore, storeKey);
    if (!pendingRead.ok) {
      return {
        status: 'error',
        reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
        errorCode: 'org_dispatch_pending_store_error',
        dispatchId: dispatch.dispatchId,
        targetUnitId: dispatch.targetUnitId,
        envelope,
        retryable: true,
        message: sanitizeMcpErrorMessage(pendingRead.error),
      };
    }
    const existingPending = pendingRead.entry ?? deliveredPendingAckFallback.get(storeKey) ?? null;
    if (existingPending) {
      return ackDeliveredDispatch({
        rowId: dispatch.id,
        dispatchId: dispatch.dispatchId,
        targetUnitId: dispatch.targetUnitId,
        targetServerId: existingPending.targetServerId,
        targetSessionKey: existingPending.targetSessionKey,
        envelope,
        deliveryStatus: existingPending.status,
        options,
        storeKey,
      });
    }

    // ALWAYS re-read the authoritative ledger row before sending (regardless of whether
    // this response was 201 or 200 reused), so staggered overlapping responses NEVER
    // double-deliver and failed/ambiguous lookups fail closed!
    const latestRes = await fetchLatestDispatchRow(dispatch.dispatchId, dispatch.targetUnitId, dispatch.id, options);
    if (!latestRes.ok) {
      return {
        status: 'error',
        reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
        errorCode: 'org_dispatch_state_check_failed',
        dispatchId: dispatch.dispatchId,
        targetUnitId: dispatch.targetUnitId,
        envelope,
        retryable: true,
        message: sanitizeMcpErrorMessage(latestRes.error),
      };
    }
    const latestRow = latestRes.row;
    if (isConfirmedDeliveredOrTerminal(latestRow)) {
      safePendingDelete(pendingStore, storeKey);
      deliveredPendingAckFallback.delete(storeKey);
      return {
        status: 'ok',
        dispatch: latestRow,
        reused: true,
        dispatchId: latestRow.dispatchId,
        targetUnitId: latestRow.targetUnitId,
        envelope,
        deliveryStatus: 'already_delivered',
      };
    }

    if (options.autoDeliver === false) {
      return {
        ...created,
        dispatchId: dispatch.dispatchId,
        targetUnitId: dispatch.targetUnitId,
        envelope,
        deliveryStatus: 'pending_delivery',
        nextStep: `Send envelope to target head and ACK via ${ORG_DISPATCH_REPORT_ACTION} with dispatch={ dispatchId: ${JSON.stringify(dispatch.dispatchId)}, targetUnitId: ${JSON.stringify(dispatch.targetUnitId)}, delivered: true }.`,
      };
    }

    // Re-read the local org snapshot RIGHT BEFORE physical delivery so deletions
    // or head swaps that happened during Step 1 create wait are respected!
    const freshSnapshotState = loadMatchingLocalSnapshot(options, currentServerId);
    const liveCoords = resolvePairedTargetCoords({
      snapshotState: freshSnapshotState,
      targetUnitId: dispatch.targetUnitId,
      argServerId: cleanStr(args.targetServerId),
      argSessionKey: cleanStr(args.targetSessionKey),
      rowServerId: dispatch.targetServerId,
      rowSessionKey: dispatch.targetSessionKey,
    });
    if (liveCoords.missingUnit) {
      return {
        ...created,
        dispatchId: dispatch.dispatchId,
        targetUnitId: dispatch.targetUnitId,
        envelope,
        deliveryStatus: 'target_missing',
        retryable: false,
        nextStep: 'Target department no longer exists in the effective org tree; cancel or re-target this dispatch instead of delivering.',
      };
    }
    const effectiveTargetServerId = liveCoords.targetServerId;
    const effectiveTargetSessionKey = liveCoords.targetSessionKey;
    if (!effectiveTargetSessionKey) {
      return {
        ...created,
        dispatchId: dispatch.dispatchId,
        targetUnitId: dispatch.targetUnitId,
        envelope,
        deliveryStatus: 'pending_target',
        nextStep: 'Target unit has no active head session; run org_units_manage(action="provision_department") then retry dispatch_task with the same dispatchId.',
      };
    }

    const isCrossServer = Boolean(
      effectiveTargetServerId
      && currentServerId
      && effectiveTargetServerId !== currentServerId,
    );
    const deliveryKey = buildOrgDispatchDeliveryKey(dispatch.dispatchId, dispatch.targetUnitId);
    const deliveryMessage = buildDispatchDeliveryMessage({
      envelope,
      dispatchId: dispatch.dispatchId,
      targetUnitId: dispatch.targetUnitId,
      title: dispatch.title,
      summary: dispatch.summary ?? summary,
    });

    let deliveryResult: { ok: boolean; status?: string; error?: string };
    if (isCrossServer) {
      if (!options.deliverCollabMessage) {
        return {
          ...created,
          dispatchId: dispatch.dispatchId,
          targetUnitId: dispatch.targetUnitId,
          envelope,
          deliveryStatus: 'pending_delivery',
          nextStep: `Send envelope via collab_send to ${effectiveTargetServerId}:${effectiveTargetSessionKey} and ACK via ${ORG_DISPATCH_REPORT_ACTION} with delivered=true.`,
        };
      }
      try {
        deliveryResult = await options.deliverCollabMessage({
          targetServer: effectiveTargetServerId!,
          targetServerId: effectiveTargetServerId!,
          targetSession: effectiveTargetSessionKey,
          message: deliveryMessage,
          idempotencyKey: deliveryKey,
        });
      } catch (err) {
        deliveryResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    } else {
      if (!options.deliverLocalMessage) {
        return {
          ...created,
          dispatchId: dispatch.dispatchId,
          targetUnitId: dispatch.targetUnitId,
          envelope,
          deliveryStatus: 'pending_delivery',
          nextStep: `Send envelope via send_im_message to ${effectiveTargetSessionKey} and ACK via ${ORG_DISPATCH_REPORT_ACTION} with delivered=true.`,
        };
      }
      try {
        deliveryResult = await options.deliverLocalMessage({
          target: effectiveTargetSessionKey,
          message: deliveryMessage,
          idempotencyKey: deliveryKey,
        });
      } catch (err) {
        deliveryResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (!deliveryResult.ok) {
      return {
        status: 'error',
        reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
        errorCode: 'org_dispatch_delivery_failed',
        dispatch,
        dispatchId: dispatch.dispatchId,
        targetUnitId: dispatch.targetUnitId,
        envelope,
        deliveryStatus: 'failed',
        retryable: true,
        message: sanitizeMcpErrorMessage(deliveryResult.error ?? 'dispatch delivery failed'),
      };
    }

    // Durably persist per-row pending-ACK record BEFORE hitting server ACK,
    // and ALWAYS attempt immediate server ACK even if local persistence fails
    // (e.g. ENOSPC) so a successful physical delivery is never left un-ACKed.
    const pendingEntry: PendingOrgDispatchAck = {
      serverId: currentServerId ?? '',
      rowId: dispatch.id,
      dispatchId: dispatch.dispatchId,
      targetUnitId: dispatch.targetUnitId,
      ...(effectiveTargetServerId ? { targetServerId: effectiveTargetServerId } : {}),
      targetSessionKey: effectiveTargetSessionKey,
      status: deliveryResult.status ?? 'delivered',
      sentAt: Date.now(),
    };
    let persistError: string | null = null;
    try {
      safePendingSet(pendingStore, storeKey, pendingEntry);
    } catch (err) {
      persistError = err instanceof Error ? err.message : String(err);
    }

    const ackResult = await ackDeliveredDispatch({
      rowId: dispatch.id,
      dispatchId: dispatch.dispatchId,
      targetUnitId: dispatch.targetUnitId,
      targetServerId: effectiveTargetServerId,
      targetSessionKey: effectiveTargetSessionKey,
      envelope,
      deliveryStatus: deliveryResult.status ?? 'delivered',
      options,
      storeKey,
    });
    if (ackResult.status === 'ok') {
      return ackResult;
    }
    if (persistError) {
      deliveredPendingAckFallback.set(storeKey, pendingEntry);
      return {
        status: 'error',
        reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
        errorCode: 'org_dispatch_ack_and_persist_failed',
        dispatchId: dispatch.dispatchId,
        targetUnitId: dispatch.targetUnitId,
        targetServerId: effectiveTargetServerId,
        targetSessionKey: effectiveTargetSessionKey,
        envelope,
        deliveryStatus: 'sent_ack_unverified',
        retryable: false,
        message: sanitizeMcpErrorMessage(
          `Message was already sent to ${effectiveTargetSessionKey}, but both local pending-ACK persistence (${persistError}) and server ACK failed; verify receipt manually before re-dispatching.`,
        ),
      };
    }
    return ackResult;
  };

  const promise = runDelivery().finally(() => {
    inflightRowDeliveries.delete(storeKey);
  });
  inflightRowDeliveries.set(storeKey, promise);
  return promise;
}

export async function reportOrgDispatch(
  args: Record<string, unknown>,
  options: OrgUnitsClientOptions = {},
): Promise<ToolResult> {
  const dispatchIdRes = validateOrgDispatchId(args.dispatchId, 'dispatchId');
  if (!dispatchIdRes.ok) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: dispatchIdRes.message,
    };
  }
  const dispatchId = dispatchIdRes.value;
  const targetUnitIdRes = validateOptionalOrgDispatchId(args.targetUnitId ?? args.unitId, 'targetUnitId');
  if (!targetUnitIdRes.ok) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: targetUnitIdRes.message,
    };
  }
  const targetUnitId = targetUnitIdRes.value ?? undefined;

  const body: Record<string, unknown> = {};
  if (targetUnitId) body.targetUnitId = targetUnitId;
  const status = cleanStr(args.dispatchStatus) ?? cleanStr(args.status);
  if (status) {
    if (
      status !== ORG_DISPATCH_STATUS.DISPATCHED
      && status !== ORG_DISPATCH_STATUS.COMPLETED
      && status !== ORG_DISPATCH_STATUS.CANCELLED
    ) {
      return {
        status: 'error',
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
        message: 'status must be dispatched, completed, or cancelled',
      };
    }
    body.status = status;
  }
  const resultSummary = cleanStr(args.resultSummary) ?? cleanStr(args.summary) ?? cleanStr(args.identityContent);
  if (resultSummary !== undefined) body.resultSummary = resultSummary;
  const taskIdRes = validateOptionalOrgDispatchId(args.taskId, 'taskId');
  if (!taskIdRes.ok) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: taskIdRes.message,
    };
  }
  if (taskIdRes.value) body.taskId = taskIdRes.value;
  if (typeof args.needsDecision === 'boolean') body.needsDecision = args.needsDecision;

  if (args.delivered === true) {
    const deliveredBody: Record<string, unknown> = {
      ...(targetUnitId ? { targetUnitId } : {}),
      ...(cleanStr(args.targetServerId) ? { targetServerId: cleanStr(args.targetServerId) } : {}),
      ...(cleanStr(args.targetSessionKey) ? { targetSessionKey: cleanStr(args.targetSessionKey) } : {}),
    };
    const deliv = await orgDispatchesHttpRequest(
      'POST',
      `${ORG_DISPATCH_API_PATH}/${encodeURIComponent(dispatchId)}/delivered`,
      deliveredBody,
      options,
    );
    if (deliv.status !== 'ok') return deliv;
    if (Object.keys(body).filter((k) => k !== 'targetUnitId').length === 0) {
      return deliv;
    }
  }

  const patchRes = await orgDispatchesHttpRequest(
    'PATCH',
    `${ORG_DISPATCH_API_PATH}/${encodeURIComponent(dispatchId)}`,
    body,
    options,
  );
  if (patchRes.status !== 'ok') return patchRes;

  const updatedDispatch = patchRes.dispatch;
  if (!isValidDispatchRow(updatedDispatch, dispatchId, targetUnitId ?? (updatedDispatch as OrgDispatchRecord | undefined)?.targetUnitId ?? '')) {
    return patchRes;
  }

  const hasSubstantiveReport =
    updatedDispatch.status === ORG_DISPATCH_STATUS.COMPLETED
    || updatedDispatch.status === ORG_DISPATCH_STATUS.CANCELLED
    || updatedDispatch.needsDecision === true
    || Boolean(updatedDispatch.resultSummary?.trim());
  if (!hasSubstantiveReport) {
    return patchRes;
  }

  const originSession = cleanStr(updatedDispatch.fromSessionKey);
  if (!originSession) {
    return { ...patchRes, originNotified: false, originNotifySkipped: 'missing_origin' };
  }

  const endpoint = await resolveEndpoint(options);
  const currentServerId = cleanStr(endpoint?.serverId);
  const originServerId = cleanStr(updatedDispatch.fromServerId);
  const callerSession = cleanStr(options.callerSessionName);
  const isCrossServer = Boolean(originServerId && currentServerId && originServerId !== currentServerId);

  if (callerSession && originSession === callerSession && !isCrossServer) {
    return { ...patchRes, originNotified: false, originNotifySkipped: 'self' };
  }

  if (patchRes.changed === false) {
    return { ...patchRes, originNotified: false, originNotifySkipped: 'unchanged' };
  }

  const reportDeliveryKey = buildOrgDispatchReportDeliveryKey(updatedDispatch);
  if (deliveredReportFingerprints.has(reportDeliveryKey)) {
    return { ...patchRes, originNotified: false, originNotifySkipped: 'duplicate' };
  }

  const reportMessage = formatOrgDispatchReportMessage(updatedDispatch);
  let deliveryResult: { ok: boolean; status?: string; error?: string };
  if (isCrossServer) {
    if (!options.deliverCollabMessage) {
      return {
        ...patchRes,
        originNotified: false,
        originNotifyError: 'cross-server collab delivery is unavailable',
      };
    }
    try {
      deliveryResult = await options.deliverCollabMessage({
        targetServer: originServerId!,
        targetServerId: originServerId!,
        targetSession: originSession,
        message: reportMessage,
        idempotencyKey: reportDeliveryKey,
      });
    } catch (err) {
      deliveryResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  } else {
    if (!options.deliverLocalMessage) {
      return {
        ...patchRes,
        originNotified: false,
        originNotifyError: 'local daemon delivery is unavailable',
      };
    }
    try {
      deliveryResult = await options.deliverLocalMessage({
        target: originSession,
        message: reportMessage,
        idempotencyKey: reportDeliveryKey,
      });
    } catch (err) {
      deliveryResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (!deliveryResult.ok) {
    return {
      ...patchRes,
      originNotified: false,
      originNotifyError: sanitizeMcpErrorMessage(deliveryResult.error ?? 'origin report notification failed'),
    };
  }
  rememberDeliveredReportFingerprint(reportDeliveryKey);
  if (isCrossServer && deliveryResult.status === COLLAB_SEND_OUTCOMES.QUEUED_OFFLINE) {
    return {
      ...patchRes,
      originNotified: false,
      originDeliveryStatus: COLLAB_SEND_OUTCOMES.QUEUED_OFFLINE,
      originNotifyError: 'Origin server is offline; report is queued for delivery on reconnect (do not resend).',
    };
  }
  return {
    ...patchRes,
    originNotified: true,
    originDeliveryStatus: deliveryResult.status ?? 'delivered',
  };
}

export async function listOrgDispatchesFromDaemon(
  args: Record<string, unknown>,
  options: OrgUnitsClientOptions = {},
): Promise<ToolResult> {
  const qs = new URLSearchParams();
  const status = cleanStr(args.dispatchStatus) ?? cleanStr(args.status);
  if (status) qs.set('status', status);
  const targetUnitId = cleanStr(args.targetUnitId) ?? cleanStr(args.unitId);
  if (targetUnitId) qs.set('targetUnitId', targetUnitId);
  const fromUnitId = cleanStr(args.fromUnitId);
  if (fromUnitId) qs.set('fromUnitId', fromUnitId);
  const dispatchId = cleanStr(args.dispatchId);
  if (dispatchId) qs.set('dispatchId', dispatchId);
  if (typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0) {
    qs.set('limit', String(Math.trunc(args.limit)));
  }
  const query = qs.toString();
  const path = query ? `${ORG_DISPATCH_API_PATH}?${query}` : ORG_DISPATCH_API_PATH;
  return orgDispatchesHttpRequest('GET', path, undefined, options);
}
