/**
 * Daemon HTTP client for cross-department dispatch ledger actions (`org_units_manage`):
 *   - `dispatch_task` (write-before-deliver -> send local/collab envelope -> ACK delivered)
 *   - `report_dispatch` (monotonic outcome/escalation report back to ledger; never re-dispatches)
 *   - `list_dispatches` (filtered listing enriched with department names)
 */

import { randomUUID } from 'node:crypto';
import {
  ORG_DISPATCH_API_PATH,
  ORG_DISPATCH_REPORT_ACTION,
  ORG_DISPATCH_STATUS,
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
  isSharedMachineAuthorityInvalidationResponse,
  resolveDaemonServerAuthHeaders,
  withSharedMachineAuthorityRetry,
} from './shared-machine-authority.js';
import type { OrgUnitsClientOptions } from './org-units-mcp.js';

type ToolResult = Record<string, unknown>;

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
        const parsed = await res.json().catch(() => null) as Record<string, unknown> | null;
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
        return {
          result: { status: 'ok', ...(parsed ?? {}) },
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

function loadMatchingLocalSnapshot(
  options: OrgUnitsClientOptions,
  serverId: string | undefined,
): OrgUnitTreeSnapshot | null {
  try {
    const snap = options.resolveLocalOrgUnitsSnapshot
      ? options.resolveLocalOrgUnitsSnapshot()
      : getLocalOrgUnitsSnapshot();
    if (!snap || snap.units.length === 0) return null;
    if (serverId && snap.serverId?.trim() && snap.serverId.trim() !== serverId) return null;
    return snap;
  } catch {
    return null;
  }
}

function buildDispatchDeliveryMessage(params: {
  envelope: string;
  dispatchId: string;
  targetUnitId: string;
  title: string;
  summary?: string;
}): string {
  const receiptCall = `${ORG_DISPATCH_REPORT_ACTION} with dispatch={ dispatchId: "${params.dispatchId}", targetUnitId: "${params.targetUnitId}", status: "completed", resultSummary: "..." }`;
  return [
    params.envelope,
    `Task: ${params.title}`,
    ...(params.summary ? [`Details: ${params.summary}`] : []),
    `Receipt: Report completion, blockers, or escalation via ${receiptCall}. Do not re-dispatch on receipts.`,
  ].join('\n');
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
  const snapshot = loadMatchingLocalSnapshot(options, currentServerId);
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
  const targetServerId = cleanStr(args.targetServerId) ?? cleanStr(targetUnit?.headServerId);
  const targetSessionKey = cleanStr(args.targetSessionKey) ?? cleanStr(targetUnit?.headSessionKey);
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
    ...(targetServerId ? { targetServerId } : {}),
    ...(targetSessionKey ? { targetSessionKey } : {}),
    ...(summary ? { summary } : {}),
    ...(taskIdRes.value ? { taskId: taskIdRes.value } : {}),
  };

  // Step 1: Write-before-deliver into the durable server ledger.
  const created = await orgDispatchesHttpRequest('POST', ORG_DISPATCH_API_PATH, body, options);
  if (created.status !== 'ok') return created;

  const dispatch = created.dispatch as OrgDispatchRecord | undefined;
  const effectiveDispatchId = dispatch?.dispatchId ?? dispatchId;
  const effectiveTargetUnitId = dispatch?.targetUnitId ?? targetUnitId;
  const effectiveFromUnitId = dispatch?.fromUnitId ?? resolvedFromUnitId ?? null;
  const effectiveReplyTo = dispatch?.fromSessionKey ?? fromSessionKey ?? null;
  const effectiveTitle = dispatch?.title ?? title;

  const envelope = formatOrgDispatchEnvelope({
    orgDispatchId: effectiveDispatchId,
    fromUnitId: effectiveFromUnitId,
    toUnitId: effectiveTargetUnitId,
    title: effectiveTitle,
    replyTo: effectiveReplyTo,
    reportAction: ORG_DISPATCH_REPORT_ACTION,
  });

  // Step 2: Skip re-delivery if already delivered or already terminal.
  if (dispatch && (isOrgDispatchTerminalStatus(dispatch.status) || (typeof dispatch.deliveredAt === 'number' && dispatch.deliveredAt > 0))) {
    return {
      ...created,
      dispatchId: effectiveDispatchId,
      targetUnitId: effectiveTargetUnitId,
      envelope,
      deliveryStatus: 'already_delivered',
    };
  }

  if (options.autoDeliver === false) {
    return {
      ...created,
      dispatchId: effectiveDispatchId,
      targetUnitId: effectiveTargetUnitId,
      envelope,
      deliveryStatus: 'pending_delivery',
      nextStep: `Send envelope to target head and ACK via ${ORG_DISPATCH_REPORT_ACTION} with dispatch={ dispatchId: "${effectiveDispatchId}", targetUnitId: "${effectiveTargetUnitId}", delivered: true }.`,
    };
  }

  const effectiveTargetServerId = dispatch?.targetServerId ?? targetServerId;
  const effectiveTargetSessionKey = dispatch?.targetSessionKey ?? targetSessionKey;
  if (!effectiveTargetSessionKey) {
    return {
      ...created,
      dispatchId: effectiveDispatchId,
      targetUnitId: effectiveTargetUnitId,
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
  const deliveryMessage = buildDispatchDeliveryMessage({
    envelope,
    dispatchId: effectiveDispatchId,
    targetUnitId: effectiveTargetUnitId,
    title: effectiveTitle,
    summary: dispatch?.summary ?? summary,
  });
  const deliveryIdempotencyKey = `org_dispatch:${effectiveDispatchId}:${effectiveTargetUnitId}`;

  let deliveryResult: { ok: boolean; status?: string; error?: string };
  if (isCrossServer) {
    if (!options.deliverCollabMessage) {
      return {
        ...created,
        dispatchId: effectiveDispatchId,
        targetUnitId: effectiveTargetUnitId,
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
        idempotencyKey: deliveryIdempotencyKey,
      });
    } catch (err) {
      deliveryResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  } else {
    if (!options.deliverLocalMessage) {
      return {
        ...created,
        dispatchId: effectiveDispatchId,
        targetUnitId: effectiveTargetUnitId,
        envelope,
        deliveryStatus: 'pending_delivery',
        nextStep: `Send envelope via send_im_message to ${effectiveTargetSessionKey} and ACK via ${ORG_DISPATCH_REPORT_ACTION} with delivered=true.`,
      };
    }
    try {
      deliveryResult = await options.deliverLocalMessage({
        target: effectiveTargetSessionKey,
        message: deliveryMessage,
        idempotencyKey: deliveryIdempotencyKey,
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
      dispatchId: effectiveDispatchId,
      targetUnitId: effectiveTargetUnitId,
      envelope,
      deliveryStatus: 'failed',
      retryable: true,
      message: sanitizeMcpErrorMessage(deliveryResult.error ?? 'dispatch delivery failed'),
    };
  }

  // Step 3: ACK confirmed delivery against the full composite key.
  const acked = await orgDispatchesHttpRequest(
    'POST',
    `${ORG_DISPATCH_API_PATH}/${encodeURIComponent(effectiveDispatchId)}/delivered`,
    {
      targetUnitId: effectiveTargetUnitId,
      ...(effectiveTargetServerId ? { targetServerId: effectiveTargetServerId } : {}),
      ...(effectiveTargetSessionKey ? { targetSessionKey: effectiveTargetSessionKey } : {}),
    },
    options,
  );
  if (acked.status !== 'ok') {
    return {
      ...acked,
      dispatchId: effectiveDispatchId,
      targetUnitId: effectiveTargetUnitId,
      envelope,
      deliveryStatus: 'ack_failed',
      retryable: true,
    };
  }
  return {
    ...acked,
    dispatchId: effectiveDispatchId,
    targetUnitId: effectiveTargetUnitId,
    envelope,
    deliveryStatus: deliveryResult.status ?? 'delivered',
  };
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
