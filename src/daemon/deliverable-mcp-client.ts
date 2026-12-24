import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import {
  DaemonSharedMachineAuthorityError,
  isSharedMachineAuthorityInvalidationResponse,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import {
  DELIVERABLES_API_PATH,
  DELIVERABLE_ERRORS,
  DELIVERABLE_LIMITS,
  type DeliverableFilterCategory,
  type DeliverableListResponse,
  type DeliverableRecord,
  type DeliverableScope,
  type RecordDeliverableInput,
} from '../../shared/deliverables.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';

const DEFAULT_TIMEOUT_MS = 15_000;

export interface DeliverableServerEndpoint {
  serverId: string;
  workerUrl: string;
  token: string;
}

export interface DeliverableMcpClientOptions {
  endpoint?: DeliverableServerEndpoint | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
}

export interface DeliverableMcpFailure {
  status: 'error';
  reason: MCPErrorReason;
  message: string;
}

export interface DeliverableListInput {
  scope?: DeliverableScope;
  sessionName?: string;
  projectDir?: string;
  category?: DeliverableFilterCategory;
  pinnedOnly?: boolean;
  query?: string;
  page?: number;
  pageSize?: number;
}

export type DeliverableRecordResult =
  | { status: 'ok'; deliverable: DeliverableRecord; created: boolean }
  | DeliverableMcpFailure;

export type DeliverableListResult =
  | ({ status: 'ok' } & DeliverableListResponse)
  | DeliverableMcpFailure;

export type DeliverableDeleteResult =
  | { status: 'ok'; deleted: boolean; id: string; reason?: typeof DELIVERABLE_ERRORS.NOT_FOUND }
  | DeliverableMcpFailure;

function failure(reason: MCPErrorReason, message: string): DeliverableMcpFailure {
  return { status: 'error', reason, message: sanitizeMcpErrorMessage(message) };
}

async function loadBoundEndpoint(): Promise<DeliverableServerEndpoint | null> {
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
  options: DeliverableMcpClientOptions,
): Promise<DeliverableServerEndpoint | DeliverableMcpFailure> {
  const endpoint = options.endpoint !== undefined ? options.endpoint : await loadBoundEndpoint();
  if (!endpoint?.serverId || !endpoint.workerUrl || !endpoint.token) {
    return failure(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'deliverable MCP requires a bound daemon server credential');
  }
  return endpoint;
}

function deliverableUrl(
  endpoint: DeliverableServerEndpoint,
  suffix: string,
  params: URLSearchParams,
  method: DaemonHttpMethod,
): string {
  if (!params.has('serverId')) params.set('serverId', endpoint.serverId);
  return daemonApiUrl(endpoint.workerUrl, method, `${DELIVERABLES_API_PATH}${suffix}?${params.toString()}`);
}

async function parseJson(res: Response): Promise<unknown> {
  try { return await res.json(); } catch { return null; }
}

function responseMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>;
    if (typeof rec.detail === 'string' && rec.detail) return `${typeof rec.error === 'string' ? `${rec.error}: ` : ''}${rec.detail}`;
    if (typeof rec.error === 'string') return rec.error;
    if (typeof rec.message === 'string') return rec.message;
  }
  return fallback;
}

function mapFailure(status: number, body: unknown): DeliverableMcpFailure {
  if (status === 400 || status === 404 || status === 409) {
    return failure(MCP_ERROR_REASONS.VALIDATION_FAILED, responseMessage(body, 'deliverable request rejected'));
  }
  if (status === 401 || status === 403) {
    return failure(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, responseMessage(body, `deliverable request forbidden (${status})`));
  }
  return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, responseMessage(body, `deliverable request failed with status ${status}`));
}

async function request(
  endpoint: DeliverableServerEndpoint,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  suffix: string,
  params: URLSearchParams,
  options: DeliverableMcpClientOptions,
  body?: unknown,
): Promise<{ status: 'ok'; httpStatus: number; body: unknown } | DeliverableMcpFailure> {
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
        const res = await (options.fetchImpl ?? fetch)(deliverableUrl(endpoint, suffix, params, method), {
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

export async function deliverableMcpRecord(
  input: RecordDeliverableInput,
  options: DeliverableMcpClientOptions = {},
): Promise<DeliverableRecordResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const shouldDefaultServerId =
    input.serverId === undefined && !input.deliverableId && !input.dedupKey;
  const payload: RecordDeliverableInput = {
    ...input,
    ...(shouldDefaultServerId ? { serverId: endpoint.serverId } : {}),
  };
  const res = await request(endpoint, 'POST', '', new URLSearchParams(), options, payload);
  if (res.status !== 'ok') return res;
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Record<string, unknown> : null;
  const deliverable = body?.deliverable as DeliverableRecord | undefined;
  if (!deliverable || typeof deliverable.id !== 'string') {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, 'deliverable record returned no item');
  }
  return { status: 'ok', deliverable, created: Boolean(body?.created) };
}

export async function deliverableMcpList(
  input: DeliverableListInput,
  options: DeliverableMcpClientOptions = {},
): Promise<DeliverableListResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const params = new URLSearchParams();
  if (input.scope) params.set('scope', input.scope);
  if (input.sessionName) params.set('sessionName', input.sessionName);
  if (input.projectDir) params.set('projectDir', input.projectDir);
  if (input.category) params.set('category', input.category);
  if (input.pinnedOnly !== undefined) params.set('pinnedOnly', String(input.pinnedOnly));
  if (input.query) params.set('q', input.query);
  if (input.page !== undefined) params.set('page', String(input.page));
  if (input.pageSize !== undefined) params.set('pageSize', String(input.pageSize));
  const res = await request(endpoint, 'GET', '', params, options);
  if (res.status !== 'ok') return res;
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Partial<DeliverableListResponse> : null;
  if (!body || !Array.isArray(body.items)) {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, 'deliverable list returned invalid response');
  }
  return {
    status: 'ok',
    items: body.items,
    total: Number(body.total ?? body.items.length),
    page: Number(body.page ?? input.page ?? 1),
    pageSize: Number(body.pageSize ?? input.pageSize ?? DELIVERABLE_LIMITS.DEFAULT_PAGE_SIZE),
    totalPages: Number(body.totalPages ?? 0),
    counts: body.counts ?? { total: Number(body.total ?? 0), pinned: 0 },
  };
}

export async function deliverableMcpDelete(
  id: string,
  options: DeliverableMcpClientOptions = {},
): Promise<DeliverableDeleteResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const res = await request(endpoint, 'DELETE', `/${encodeURIComponent(id)}`, new URLSearchParams(), options);
  if (res.status !== 'ok') return res;
  if (res.httpStatus === 404) {
    return { status: 'ok', deleted: false, id, reason: DELIVERABLE_ERRORS.NOT_FOUND };
  }
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Record<string, unknown> : null;
  const deleted = Boolean(body?.deleted);
  return {
    status: 'ok',
    deleted,
    id,
    ...(!deleted ? { reason: DELIVERABLE_ERRORS.NOT_FOUND } : {}),
  };
}
