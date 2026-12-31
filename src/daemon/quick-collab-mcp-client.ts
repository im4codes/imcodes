/**
 * Daemon-authenticated HTTP client helpers for Quick-Collab MCP endpoints.
 */
import {
  QUICK_COLLAB_API_PATH,
  type QuickCollabAgentDto,
  type QuickCollabCandidatesResponse,
  type QuickCollabSendStatus,
  type QuickCollabSendTargetInput,
} from '../../shared/quick-collab-agents.js';
import type { QuickCollabAddApprovalRecord } from '../../shared/quick-collab-approvals.js';
import { loadDaemonCredential, type DaemonCredential } from './machine-mcp-deps.js';
import { resolveDaemonServerAuthHeaders } from './shared-machine-authority.js';

const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

export interface QuickCollabMcpClientDeps {
  loadCredential?: () => Promise<DaemonCredential | null>;
  fetchImpl?: typeof fetch;
  sharedMachineAuthority?: string | null;
}

export class QuickCollabClientError extends Error {
  readonly code: string;
  readonly httpStatus?: number;
  constructor(code: string, message: string, httpStatus?: number) {
    super(message);
    this.name = 'QuickCollabClientError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export async function callQuickCollabMcpApi<T>(
  path: string,
  body: Record<string, unknown> | undefined,
  deps?: QuickCollabMcpClientDeps,
  options?: { basePath?: string; method?: 'GET' | 'POST' },
): Promise<T> {
  const loadCred = deps?.loadCredential ?? loadDaemonCredential;
  const cred = await loadCred();
  if (!cred?.serverUrl || !cred?.serverId || !cred?.token) {
    throw new QuickCollabClientError('quick_collab_not_connected', 'Daemon is not bound to a server');
  }
  const fetchFn = deps?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_HTTP_TIMEOUT_MS);
  const method = options?.method ?? 'POST';
  const basePath = options?.basePath ?? QUICK_COLLAB_API_PATH;
  try {
    const headers = await resolveDaemonServerAuthHeaders(
      {
        serverId: cred.serverId,
        token: cred.token,
        ...(deps?.sharedMachineAuthority !== undefined ? { sharedMachineAuthority: deps.sharedMachineAuthority } : {}),
      },
      { extraHeaders: method === 'POST' ? { 'Content-Type': 'application/json' } : {} },
    );
    const res = await fetchFn(`${cred.serverUrl.replace(/\/+$/, '')}${basePath}${path}`, {
      method,
      headers,
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const code = typeof json.error === 'string' ? json.error : 'quick_collab_request_failed';
      const msg = typeof json.message === 'string' ? json.message : code;
      throw new QuickCollabClientError(code, msg, res.status);
    }
    return json as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function quickCollabMcpList(
  params: { hostSessionKey: string; includeCandidates?: boolean; includeExternal?: boolean },
  deps?: QuickCollabMcpClientDeps,
): Promise<{ agents: QuickCollabAgentDto[]; candidates?: QuickCollabCandidatesResponse }> {
  return callQuickCollabMcpApi('/mcp/list', params, deps);
}

export async function quickCollabMcpAdd(
  params: {
    hostSessionKey: string;
    targetSessionKey: string;
    targetServerId?: string;
    customAlias?: string;
    reason?: string;
  },
  deps?: QuickCollabMcpClientDeps,
): Promise<{
  agent?: QuickCollabAgentDto;
  duplicated?: boolean;
  count?: number;
  pendingApproval?: boolean;
  approval?: QuickCollabAddApprovalRecord;
  message?: string;
}> {
  return callQuickCollabMcpApi('/mcp/add', params, deps);
}

export async function quickCollabMcpRemove(
  params: {
    hostSessionKey: string;
    agentId?: string;
    targetServerId?: string;
    targetSessionKey?: string;
    alias?: string;
  },
  deps?: QuickCollabMcpClientDeps,
): Promise<{ ok: true; id: string; removedAlias?: string; count: number }> {
  return callQuickCollabMcpApi('/mcp/remove', params, deps);
}

export async function quickCollabMcpSend(
  params: {
    hostSessionKey: string;
    targetServerId?: string;
    targetSessionKey?: string;
    message?: string;
    bodyByServer?: Record<string, string>;
    targets?: QuickCollabSendTargetInput[];
    alias?: string;
    all?: boolean;
    council?: boolean;
    wakeHostOnReply?: boolean;
    threadId?: string;
    closeThread?: boolean;
  },
  deps?: QuickCollabMcpClientDeps,
): Promise<{
  correlationId?: string;
  messageId?: string;
  threadId?: string;
  batchId?: string;
  deliveryStatus?: QuickCollabSendStatus;
  closed?: boolean;
}> {
  return callQuickCollabMcpApi('/mcp/send', params, deps);
}
