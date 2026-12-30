import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import {
  DaemonSharedMachineAuthorityError,
  isSharedMachineAuthorityInvalidationResponse,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import {
  RECENT_TOPICS_API_PATH,
  RECENT_TOPIC_ERRORS,
  RECENT_TOPIC_LIMITS,
  type RecentTopicListResponse,
  type RecentTopicRecord,
  type RecentTopicScope,
  type RecordRecentTopicInput,
} from '../../shared/recent-topics.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';

const DEFAULT_TIMEOUT_MS = 15_000;

export interface RecentTopicServerEndpoint {
  serverId: string;
  workerUrl: string;
  token: string;
}

export interface RecentTopicMcpClientOptions {
  endpoint?: RecentTopicServerEndpoint | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
}

export interface RecentTopicMcpFailure {
  status: 'error';
  reason: MCPErrorReason;
  message: string;
}

export interface RecentTopicListInput {
  scope?: RecentTopicScope;
  sessionName?: string;
  query?: string;
  includeArchived?: boolean;
  page?: number;
  pageSize?: number;
}

export type RecentTopicRecordResult =
  | { status: 'ok'; topic: RecentTopicRecord; created: boolean }
  | RecentTopicMcpFailure;

export type RecentTopicListResult =
  | ({ status: 'ok' } & RecentTopicListResponse)
  | RecentTopicMcpFailure;

export type RecentTopicDeleteResult =
  | { status: 'ok'; deleted: boolean; id: string; reason?: typeof RECENT_TOPIC_ERRORS.NOT_FOUND }
  | RecentTopicMcpFailure;

function failure(reason: MCPErrorReason, message: string): RecentTopicMcpFailure {
  return { status: 'error', reason, message: sanitizeMcpErrorMessage(message) };
}

async function loadBoundEndpoint(): Promise<RecentTopicServerEndpoint | null> {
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
  options: RecentTopicMcpClientOptions,
): Promise<RecentTopicServerEndpoint | RecentTopicMcpFailure> {
  const endpoint = options.endpoint !== undefined ? options.endpoint : await loadBoundEndpoint();
  if (!endpoint?.serverId || !endpoint.workerUrl || !endpoint.token) {
    return failure(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'recent topic MCP requires a bound daemon server credential');
  }
  return endpoint;
}

function topicUrl(
  endpoint: RecentTopicServerEndpoint,
  suffix: string,
  params: URLSearchParams,
  method: DaemonHttpMethod,
): string {
  if (!params.has('serverId')) params.set('serverId', endpoint.serverId);
  return daemonApiUrl(endpoint.workerUrl, method, `${RECENT_TOPICS_API_PATH}${suffix}?${params.toString()}`);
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

function mapFailure(status: number, body: unknown): RecentTopicMcpFailure {
  if (status === 400 || status === 404 || status === 409) {
    return failure(MCP_ERROR_REASONS.VALIDATION_FAILED, responseMessage(body, 'recent topic request rejected'));
  }
  if (status === 401 || status === 403) {
    return failure(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, responseMessage(body, `recent topic request forbidden (${status})`));
  }
  return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, responseMessage(body, `recent topic request failed with status ${status}`));
}

async function request(
  endpoint: RecentTopicServerEndpoint,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  suffix: string,
  params: URLSearchParams,
  options: RecentTopicMcpClientOptions,
  body?: unknown,
): Promise<{ status: 'ok'; httpStatus: number; body: unknown } | RecentTopicMcpFailure> {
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
        const res = await (options.fetchImpl ?? fetch)(topicUrl(endpoint, suffix, params, method), {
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

export async function recentTopicMcpRecord(
  input: RecordRecentTopicInput,
  options: RecentTopicMcpClientOptions = {},
): Promise<RecentTopicRecordResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const shouldDefaultServerId = input.serverId === undefined && !input.topicId;
  const payload: RecordRecentTopicInput = {
    ...input,
    ...(shouldDefaultServerId ? { serverId: endpoint.serverId } : {}),
  };
  const res = await request(endpoint, 'POST', '', new URLSearchParams(), options, payload);
  if (res.status !== 'ok') return res;
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Record<string, unknown> : null;
  const topic = body?.topic as RecentTopicRecord | undefined;
  if (!topic || typeof topic.id !== 'string') {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, 'recent topic record returned no item');
  }
  return { status: 'ok', topic, created: Boolean(body?.created) };
}

export async function recentTopicMcpList(
  input: RecentTopicListInput,
  options: RecentTopicMcpClientOptions = {},
): Promise<RecentTopicListResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const params = new URLSearchParams();
  if (input.scope) params.set('scope', input.scope);
  if (input.sessionName) params.set('sessionName', input.sessionName);
  if (input.query) params.set('q', input.query);
  if (input.includeArchived !== undefined) params.set('includeArchived', String(input.includeArchived));
  if (input.page !== undefined) params.set('page', String(input.page));
  if (input.pageSize !== undefined) params.set('pageSize', String(input.pageSize));
  const res = await request(endpoint, 'GET', '', params, options);
  if (res.status !== 'ok') return res;
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Partial<RecentTopicListResponse> : null;
  if (!body || !Array.isArray(body.items)) {
    return failure(MCP_ERROR_REASONS.INTERNAL_ERROR, 'recent topic list returned invalid response');
  }
  return {
    status: 'ok',
    items: body.items,
    total: Number(body.total ?? body.items.length),
    page: Number(body.page ?? input.page ?? 1),
    pageSize: Number(body.pageSize ?? input.pageSize ?? RECENT_TOPIC_LIMITS.DEFAULT_PAGE_SIZE),
    totalPages: Number(body.totalPages ?? 0),
    counts: body.counts ?? { total: Number(body.total ?? 0), pinned: 0, active: 0 },
  };
}

export async function recentTopicMcpDelete(
  id: string,
  options: RecentTopicMcpClientOptions = {},
): Promise<RecentTopicDeleteResult> {
  const endpoint = await getEndpoint(options);
  if ('status' in endpoint) return endpoint;
  const res = await request(endpoint, 'DELETE', `/${encodeURIComponent(id)}`, new URLSearchParams(), options);
  if (res.status !== 'ok') return res;
  if (res.httpStatus === 404) {
    return { status: 'ok', deleted: false, id, reason: RECENT_TOPIC_ERRORS.NOT_FOUND };
  }
  if (res.httpStatus < 200 || res.httpStatus >= 300) return mapFailure(res.httpStatus, res.body);
  const body = res.body && typeof res.body === 'object' ? res.body as Record<string, unknown> : null;
  const deleted = Boolean(body?.deleted);
  return {
    status: 'ok',
    deleted,
    id,
    ...(!deleted ? { reason: RECENT_TOPIC_ERRORS.NOT_FOUND } : {}),
  };
}
