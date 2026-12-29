import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import {
  WORK_REPORTS_API_PATH,
  WORK_REPORT_ERRORS,
  WORK_REPORT_LIMITS,
  type SubmitWorkReportInput,
  type WorkReportListFilter,
  type WorkReportListResponse,
  type WorkReportRecord,
} from '../../shared/work-reports.js';
import {
  DaemonSharedMachineAuthorityError,
  isSharedMachineAuthorityInvalidationResponse,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';

const DEFAULT_TIMEOUT_MS = 15_000;

export interface WorkReportServerEndpoint {
  serverId: string;
  workerUrl: string;
  token: string;
}

export interface WorkReportMcpClientOptions {
  endpoint?: WorkReportServerEndpoint | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
}

export interface WorkReportMcpFailure {
  status: 'error';
  reason: MCPErrorReason;
  message: string;
}

export type WorkReportSubmitResult =
  | { status: 'ok'; report: WorkReportRecord; created: boolean; updated: boolean }
  | WorkReportMcpFailure;

export type WorkReportListResult =
  | ({ status: 'ok' } & WorkReportListResponse)
  | WorkReportMcpFailure;

export type WorkReportDeleteResult =
  | { status: 'ok'; deleted: boolean; id: string; reason?: typeof WORK_REPORT_ERRORS.NOT_FOUND }
  | WorkReportMcpFailure;

function failure(reason: MCPErrorReason, message: string): WorkReportMcpFailure {
  return { status: 'error', reason, message: sanitizeMcpErrorMessage(message) };
}

async function loadBoundEndpoint(): Promise<WorkReportServerEndpoint | null> {
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    const creds = await loadCredentials();
    if (!creds?.serverId || !creds.workerUrl || !creds.token) return null;
    return { serverId: creds.serverId, workerUrl: creds.workerUrl, token: creds.token };
  } catch {
    return null;
  }
}

async function getEndpoint(
  options: WorkReportMcpClientOptions,
): Promise<WorkReportServerEndpoint | WorkReportMcpFailure> {
  const endpoint = options.endpoint !== undefined ? options.endpoint : await loadBoundEndpoint();
  if (!endpoint?.serverId || !endpoint.workerUrl || !endpoint.token) {
    return failure(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'work report MCP requires a bound daemon server credential');
  }
  return endpoint;
}

function workReportUrl(
  endpoint: WorkReportServerEndpoint,
  suffix: string,
  params: URLSearchParams,
  method: DaemonHttpMethod,
  includeDefaultServerId: boolean,
): string {
  if (includeDefaultServerId && !params.has('serverId')) {
    params.set('serverId', endpoint.serverId);
  }
  const query = params.toString();
  const pathWithQuery = query
    ? `${WORK_REPORTS_API_PATH}${suffix}?${query}`
    : `${WORK_REPORTS_API_PATH}${suffix}`;
  return daemonApiUrl(endpoint.workerUrl, method, pathWithQuery);
}

async function parseJson(res: Response): Promise<unknown> {
  try { return await res.json(); } catch { return null; }
}

function responseMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>;
    if (typeof rec.detail === 'string' && rec.detail) {
      return `${typeof rec.error === 'string' ? `${rec.error}: ` : ''}${rec.detail}`;
    }
    if (typeof rec.error === 'string') return rec.error;
    if (typeof rec.message === 'string') return rec.message;
  }
  return fallback;
}

function mapFailure(status: number, body: unknown): WorkReportMcpFailure {
  if (status === 400 || status === 404 || status === 409) {
    return failure(MCP_ERROR_REASONS.VALIDATION_FAILED, responseMessage(body, 'work report request rejected'));
  }
  if (status === 401 || status === 403) {
    return failure(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, responseMessage(body, `work report request forbidden (${status})`));
  }
  return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, responseMessage(body, `work report request failed with status ${status}`));
}

async function request(
  endpoint: WorkReportServerEndpoint,
  method: 'GET' | 'POST' | 'DELETE',
  suffix: string,
  params: URLSearchParams,
  options: WorkReportMcpClientOptions,
  includeDefaultServerId: boolean,
  body?: unknown,
): Promise<{ status: 'ok'; httpStatus: number; body: unknown } | WorkReportMcpFailure> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  timer.unref?.();
  try {
    return await withSharedMachineAuthorityRetry(
      {
        loadSharedMachineAuthority: options.loadSharedMachineAuthority,
        refreshSharedMachineAuthority: options.refreshSharedMachineAuthority,
      },
      async (authority) => {
        const headers = daemonServerAuthHeaders(
          { serverId: endpoint.serverId, token: endpoint.token, sharedMachineAuthority: authority },
          body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        );
        const url = workReportUrl(endpoint, suffix, params, method, includeDefaultServerId);
        const res = await (options.fetchImpl ?? fetch)(url, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: controller.signal,
        });
        const parsed = await parseJson(res);
        return {
          result: { status: 'ok' as const, httpStatus: res.status, body: parsed },
          authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(res, parsed),
        };
      },
    );
  } catch (err) {
    if (err instanceof DaemonSharedMachineAuthorityError) {
      return failure(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, err.message);
    }
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}

export async function workReportMcpSubmit(
  input: SubmitWorkReportInput,
  options: WorkReportMcpClientOptions = {},
): Promise<WorkReportSubmitResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const shouldDefaultServerId = input.serverId === undefined && !input.reportId;
  const payload: SubmitWorkReportInput = {
    ...input,
    ...(shouldDefaultServerId ? { serverId: endpoint.serverId } : {}),
  };
  const res = await request(endpoint, 'POST', '', new URLSearchParams(), options, true, payload);
  if (res.status !== 'ok') return res;
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Record<string, unknown> : null;
  const report = body?.report as WorkReportRecord | undefined;
  if (!report || typeof report.id !== 'string') {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, 'work report submit returned no item');
  }
  return {
    status: 'ok',
    report,
    created: Boolean(body?.created),
    updated: Boolean(body?.updated),
  };
}

export async function workReportMcpList(
  input: WorkReportListFilter,
  options: WorkReportMcpClientOptions = {},
): Promise<WorkReportListResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const params = new URLSearchParams();
  if (input.q) params.set('q', input.q);
  if (input.category) params.set('category', input.category);
  if (input.outcome) params.set('outcome', input.outcome);
  if (input.reviewStatus) params.set('reviewStatus', input.reviewStatus);
  if (input.starredOnly !== undefined) params.set('starredOnly', String(input.starredOnly));
  if (input.needsDecisionOnly !== undefined) params.set('needsDecisionOnly', String(input.needsDecisionOnly));
  if (input.failedOrAttentionOnly !== undefined) params.set('failedOrAttentionOnly', String(input.failedOrAttentionOnly));
  if (input.serverId) params.set('serverId', input.serverId);
  if (input.projectName) params.set('projectName', input.projectName);
  if (input.fromTs !== undefined) params.set('fromTs', String(input.fromTs));
  if (input.toTs !== undefined) params.set('toTs', String(input.toTs));
  if (input.page !== undefined) params.set('page', String(input.page));
  if (input.pageSize !== undefined) params.set('pageSize', String(input.pageSize));
  // Omit default ?serverId= on GET so owners can search across all their machines;
  // explicit input.serverId is preserved for both filtering and sticky routing.
  const res = await request(endpoint, 'GET', '', params, options, false);
  if (res.status !== 'ok') return res;
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Partial<WorkReportListResponse> : null;
  if (!body || !Array.isArray(body.items)) {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, 'work report list returned invalid response');
  }
  return {
    status: 'ok',
    items: body.items,
    total: Number(body.total ?? body.items.length),
    page: Number(body.page ?? input.page ?? 1),
    pageSize: Number(body.pageSize ?? input.pageSize ?? WORK_REPORT_LIMITS.DEFAULT_PAGE_SIZE),
    counts: body.counts as WorkReportListResponse['counts'],
    groups: Array.isArray(body.groups) ? body.groups : [],
  };
}

export async function workReportMcpDelete(
  id: string,
  options: WorkReportMcpClientOptions = {},
): Promise<WorkReportDeleteResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const res = await request(endpoint, 'DELETE', `/${encodeURIComponent(id)}`, new URLSearchParams(), options, true);
  if (res.status !== 'ok') return res;
  if (res.httpStatus === 404) {
    return { status: 'ok', deleted: false, id, reason: WORK_REPORT_ERRORS.NOT_FOUND };
  }
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Record<string, unknown> : null;
  const deleted = Boolean(body?.deleted);
  return {
    status: 'ok',
    deleted,
    id,
    ...(!deleted ? { reason: WORK_REPORT_ERRORS.NOT_FOUND } : {}),
  };
}
