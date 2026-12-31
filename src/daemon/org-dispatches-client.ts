/**
 * Daemon HTTP client for cross-department dispatch ledger actions (`org_units_manage`):
 *   - `dispatch_task` (per-caller auth write-before-deliver -> coalesced send -> durable ACK)
 *   - `report_dispatch` (monotonic outcome/escalation report back to ledger; never re-dispatches)
 *   - `list_dispatches` (filtered listing enriched with department names)
 */

import { randomUUID } from 'node:crypto';
import {
  ORG_DISPATCH_API_PATH,
  ORG_DISPATCH_REPORT_ACTION,
  ORG_DISPATCH_STATUS,
  buildOrgDispatchDeliveryKey,
  formatOrgDispatchEnvelope,
  isOrgDispatchTerminalStatus,
  validateOptionalOrgDispatchId,
  validateOrgDispatchId,
  type OrgDispatchRecord,
} from '../../shared/org-dispatches.js';
import type { OrgUnitTreeSnapshot } from '../../shared/org-units.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import { getLocalOrgUnitsSnapshot } from './org-units-local-store.js';
import {
  createFileOrgDispatchPendingAckStore,
  type OrgDispatchPendingAckStore,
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
    'Never mark blockers or escalations as completed, and never re-dispatch on receipts.',
  ].join('\n');
}

function isValidDispatchRow(
  raw: unknown,
  expectedDispatchId: string,
  expectedTargetUnitId: string,
): raw is OrgDispatchRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return typeof r.id === 'string' && r.id.trim().length > 0
    && r.dispatchId === expectedDispatchId
    && r.targetUnitId === expectedTargetUnitId
    && typeof r.status === 'string';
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

function safePendingGet(store: OrgDispatchPendingAckStore, key: string) {
  try {
    return store.get(key);
  } catch {
    return null;
  }
}

function safePendingSet(
  store: OrgDispatchPendingAckStore,
  key: string,
  entry: Parameters<OrgDispatchPendingAckStore['set']>[1],
): void {
  try {
    store.set(key, entry);
  } catch {
    // Best-effort durable persistence in constrained environments.
  }
}

function safePendingDelete(store: OrgDispatchPendingAckStore, key: string): void {
  try {
    store.delete(key);
  } catch {
    // Best-effort cleanup.
  }
}

async function ackDeliveredDispatch(params: {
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
  const ackDispatch = acked.dispatch;
  if (!ackDispatch || typeof ackDispatch !== 'object' || Array.isArray(ackDispatch)) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
      errorCode: 'org_dispatch_invalid_response',
      dispatchId: params.dispatchId,
      targetUnitId: params.targetUnitId,
      envelope: params.envelope,
      deliveryStatus: 'ack_failed',
      retryable: true,
      message: 'ACK response missing dispatch record',
    };
  }
  const rec = ackDispatch as Record<string, unknown>;
  if (
    (rec.dispatchId !== undefined && rec.dispatchId !== params.dispatchId)
    || (rec.targetUnitId !== undefined && rec.targetUnitId !== params.targetUnitId)
  ) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
      errorCode: 'org_dispatch_invalid_response',
      dispatchId: params.dispatchId,
      targetUnitId: params.targetUnitId,
      envelope: params.envelope,
      deliveryStatus: 'ack_failed',
      retryable: true,
      message: 'ACK response dispatch key mismatch',
    };
  }
  safePendingDelete(resolvePendingStore(params.options), params.storeKey);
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
  // Never coalesce BEFORE caller auth so one caller's auth failure cannot poison or bypass another's.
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

  // Step 2: Skip re-delivery if already ACKed in ledger or already terminal.
  if (isOrgDispatchTerminalStatus(dispatch.status) || (typeof dispatch.deliveredAt === 'number' && dispatch.deliveredAt > 0)) {
    safePendingDelete(pendingStore, storeKey);
    return {
      ...created,
      dispatchId: dispatch.dispatchId,
      targetUnitId: dispatch.targetUnitId,
      envelope,
      deliveryStatus: 'already_delivered',
    };
  }

  // Step 3: Coalesce physical delivery/ACK strictly by verified authoritative ledger row ID.
  const existingInflight = inflightRowDeliveries.get(storeKey);
  if (existingInflight) {
    return existingInflight;
  }

  const runDelivery = async (): Promise<ToolResult> => {
    // If a prior attempt already delivered this row and only ACK failed (even across restarts / >10m),
    // replay ACK ONLY with the original delivered recipient coordinates.
    const pendingAck = safePendingGet(pendingStore, storeKey);
    if (pendingAck) {
      return ackDeliveredDispatch({
        dispatchId: dispatch.dispatchId,
        targetUnitId: dispatch.targetUnitId,
        targetServerId: pendingAck.targetServerId,
        targetSessionKey: pendingAck.targetSessionKey,
        envelope,
        deliveryStatus: pendingAck.status,
        options,
        storeKey,
      });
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

    // Re-resolve current un-ACKed target head atomically from the effective snapshot.
    const liveCoords = resolvePairedTargetCoords({
      snapshotState,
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

    // Durably persist pending-ACK record BEFORE hitting server ACK so restarts / long outages never re-deliver.
    safePendingSet(pendingStore, storeKey, {
      serverId: currentServerId ?? '',
      rowId: dispatch.id,
      dispatchId: dispatch.dispatchId,
      targetUnitId: dispatch.targetUnitId,
      ...(effectiveTargetServerId ? { targetServerId: effectiveTargetServerId } : {}),
      targetSessionKey: effectiveTargetSessionKey,
      status: deliveryResult.status ?? 'delivered',
      sentAt: Date.now(),
    });

    return ackDeliveredDispatch({
      dispatchId: dispatch.dispatchId,
      targetUnitId: dispatch.targetUnitId,
      targetServerId: effectiveTargetServerId,
      targetSessionKey: effectiveTargetSessionKey,
      envelope,
      deliveryStatus: deliveryResult.status ?? 'delivered',
      options,
      storeKey,
    });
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

  return orgDispatchesHttpRequest(
    'PATCH',
    `${ORG_DISPATCH_API_PATH}/${encodeURIComponent(dispatchId)}`,
    body,
    options,
  );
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
