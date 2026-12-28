import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import {
  WORK_PLANS_API_PATH,
  WORK_PLAN_ERRORS,
  WORK_PLAN_LIMITS,
  type SubmitWorkPlanInput,
  type UpdateWorkPlanInput,
  type WorkPlanListFilter,
  type WorkPlanListResponse,
  type WorkPlanRecord,
} from '../../shared/work-plans.js';
import {
  DaemonSharedMachineAuthorityError,
  isSharedMachineAuthorityInvalidationResponse,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';

const DEFAULT_TIMEOUT_MS = 15_000;

export interface WorkPlanServerEndpoint {
  serverId: string;
  workerUrl: string;
  token: string;
}

export interface WorkPlanMcpClientOptions {
  endpoint?: WorkPlanServerEndpoint | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
}

export interface WorkPlanMcpFailure {
  status: 'error';
  reason: MCPErrorReason;
  message: string;
}

export type WorkPlanSubmitResult =
  | { status: 'ok'; plan: WorkPlanRecord; created: boolean; updated: boolean }
  | WorkPlanMcpFailure;

export type WorkPlanUpdateResult =
  | { status: 'ok'; plan: WorkPlanRecord }
  | WorkPlanMcpFailure;

export type WorkPlanListResult =
  | ({ status: 'ok' } & WorkPlanListResponse)
  | WorkPlanMcpFailure;

export type WorkPlanDeleteResult =
  | { status: 'ok'; deleted: boolean; id: string; reason?: typeof WORK_PLAN_ERRORS.NOT_FOUND }
  | WorkPlanMcpFailure;

function failure(reason: MCPErrorReason, message: string): WorkPlanMcpFailure {
  return { status: 'error', reason, message: sanitizeMcpErrorMessage(message) };
}

async function loadBoundEndpoint(): Promise<WorkPlanServerEndpoint | null> {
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
  options: WorkPlanMcpClientOptions,
): Promise<WorkPlanServerEndpoint | WorkPlanMcpFailure> {
  const endpoint = options.endpoint !== undefined ? options.endpoint : await loadBoundEndpoint();
  if (!endpoint?.serverId || !endpoint.workerUrl || !endpoint.token) {
    return failure(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'work plan MCP requires a bound daemon server credential');
  }
  return endpoint;
}

function workPlanUrl(
  endpoint: WorkPlanServerEndpoint,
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
    ? `${WORK_PLANS_API_PATH}${suffix}?${query}`
    : `${WORK_PLANS_API_PATH}${suffix}`;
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

function mapFailure(status: number, body: unknown): WorkPlanMcpFailure {
  if (status === 400 || status === 404 || status === 409) {
    return failure(MCP_ERROR_REASONS.VALIDATION_FAILED, responseMessage(body, 'work plan request rejected'));
  }
  if (status === 401 || status === 403) {
    return failure(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, responseMessage(body, `work plan request forbidden (${status})`));
  }
  return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, responseMessage(body, `work plan request failed with status ${status}`));
}

async function request(
  endpoint: WorkPlanServerEndpoint,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  suffix: string,
  params: URLSearchParams,
  options: WorkPlanMcpClientOptions,
  includeDefaultServerId: boolean,
  body?: unknown,
): Promise<{ status: 'ok'; httpStatus: number; body: unknown } | WorkPlanMcpFailure> {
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
        const url = workPlanUrl(endpoint, suffix, params, method, includeDefaultServerId);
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

export async function workPlanMcpSubmit(
  input: SubmitWorkPlanInput,
  options: WorkPlanMcpClientOptions = {},
): Promise<WorkPlanSubmitResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const shouldDefaultServerId = input.serverId === undefined && !input.planId;
  const payload: SubmitWorkPlanInput = {
    ...input,
    ...(shouldDefaultServerId ? { serverId: endpoint.serverId } : {}),
  };
  const res = await request(endpoint, 'POST', '', new URLSearchParams(), options, true, payload);
  if (res.status !== 'ok') return res;
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Record<string, unknown> : null;
  const plan = body?.plan as WorkPlanRecord | undefined;
  if (!plan || typeof plan.id !== 'string') {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, 'work plan submit returned no item');
  }
  return {
    status: 'ok',
    plan,
    created: Boolean(body?.created),
    updated: Boolean(body?.updated),
  };
}

export async function workPlanMcpUpdate(
  planId: string,
  patch: UpdateWorkPlanInput,
  options: WorkPlanMcpClientOptions = {},
): Promise<WorkPlanUpdateResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const res = await request(endpoint, 'PATCH', `/${encodeURIComponent(planId)}`, new URLSearchParams(), options, true, patch);
  if (res.status !== 'ok') return res;
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Record<string, unknown> : null;
  const plan = body?.plan as WorkPlanRecord | undefined;
  if (!plan || typeof plan.id !== 'string') {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, 'work plan update returned no item');
  }
  return { status: 'ok', plan };
}

export async function workPlanMcpList(
  input: WorkPlanListFilter,
  options: WorkPlanMcpClientOptions = {},
): Promise<WorkPlanListResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const params = new URLSearchParams();
  if (input.q) params.set('q', input.q);
  if (input.status) params.set('status', input.status);
  if (input.cadence) params.set('cadence', input.cadence);
  if (input.starredOnly !== undefined) params.set('starredOnly', String(input.starredOnly));
  if (input.serverId) params.set('serverId', input.serverId);
  if (input.projectName) params.set('projectName', input.projectName);
  if (input.page !== undefined) params.set('page', String(input.page));
  if (input.pageSize !== undefined) params.set('pageSize', String(input.pageSize));
  // Omit default ?serverId= on GET so owners can list plans across all their machines.
  const res = await request(endpoint, 'GET', '', params, options, false);
  if (res.status !== 'ok') return res;
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Partial<WorkPlanListResponse> : null;
  if (!body || !Array.isArray(body.items)) {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, 'work plan list returned invalid response');
  }
  return {
    status: 'ok',
    items: body.items,
    total: Number(body.total ?? body.items.length),
    page: Number(body.page ?? input.page ?? 1),
    pageSize: Number(body.pageSize ?? input.pageSize ?? WORK_PLAN_LIMITS.DEFAULT_PAGE_SIZE),
    counts: body.counts as WorkPlanListResponse['counts'],
    groups: Array.isArray(body.groups) ? body.groups : [],
  };
}

export async function workPlanMcpDelete(
  id: string,
  options: WorkPlanMcpClientOptions = {},
): Promise<WorkPlanDeleteResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const res = await request(endpoint, 'DELETE', `/${encodeURIComponent(id)}`, new URLSearchParams(), options, true);
  if (res.status !== 'ok') return res;
  if (res.httpStatus === 404) {
    return { status: 'ok', deleted: false, id, reason: WORK_PLAN_ERRORS.NOT_FOUND };
  }
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Record<string, unknown> : null;
  return { status: 'ok', deleted: Boolean(body?.deleted), id };
}
