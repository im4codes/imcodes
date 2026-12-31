/**
 * Daemon HTTP client for cross-department dispatch ledger actions (`org_units_manage`):
 *   - `dispatch_task` (write-before-deliver ledger entry + optional structured envelope)
 *   - `report_dispatch` (monotonic outcome/escalation report back to ledger)
 *   - `list_dispatches` (filtered listing enriched with department names)
 */

import { randomUUID } from 'node:crypto';
import {
  ORG_DISPATCH_API_PATH,
  ORG_DISPATCH_STATUS,
  formatOrgDispatchEnvelope,
  type OrgDispatchRecord,
} from '../../shared/org-dispatches.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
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

export async function dispatchOrgTask(
  args: Record<string, unknown>,
  options: OrgUnitsClientOptions = {},
): Promise<ToolResult> {
  const targetUnitId = cleanStr(args.targetUnitId) ?? cleanStr(args.unitId);
  const title = cleanStr(args.title) ?? cleanStr(args.name);
  if (!targetUnitId || !title) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: 'targetUnitId (or unitId) and title (or name) are required for dispatch_task',
    };
  }
  const dispatchId = cleanStr(args.dispatchId) ?? `od_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const body: Record<string, unknown> = {
    dispatchId,
    targetUnitId,
    title,
  };
  for (const key of ['fromUnitId', 'fromServerId', 'fromSessionKey', 'targetServerId', 'targetSessionKey', 'summary', 'taskId']) {
    const val = cleanStr(args[key]);
    if (val) body[key] = val;
  }
  if (!body.summary) {
    const fallbackSummary = cleanStr(args.identityContent);
    if (fallbackSummary) body.summary = fallbackSummary;
  }

  const created = await orgDispatchesHttpRequest('POST', ORG_DISPATCH_API_PATH, body, options);
  if (created.status !== 'ok') return created;

  const dispatch = created.dispatch as OrgDispatchRecord | undefined;
  const envelope = formatOrgDispatchEnvelope({
    orgDispatchId: dispatch?.dispatchId ?? dispatchId,
    fromUnitId: dispatch?.fromUnitId ?? cleanStr(args.fromUnitId) ?? null,
    toUnitId: dispatch?.targetUnitId ?? targetUnitId,
    title: dispatch?.title ?? title,
    replyTo: dispatch?.fromSessionKey ?? cleanStr(args.fromSessionKey) ?? null,
  });
  return {
    ...created,
    dispatchId: dispatch?.dispatchId ?? dispatchId,
    envelope,
  };
}

export async function reportOrgDispatch(
  args: Record<string, unknown>,
  options: OrgUnitsClientOptions = {},
): Promise<ToolResult> {
  const dispatchId = cleanStr(args.dispatchId);
  if (!dispatchId) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: 'dispatchId is required for report_dispatch',
    };
  }
  const body: Record<string, unknown> = {};
  const targetUnitId = cleanStr(args.targetUnitId) ?? cleanStr(args.unitId);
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
  const taskId = cleanStr(args.taskId);
  if (taskId) body.taskId = taskId;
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
