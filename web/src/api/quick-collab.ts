/**
 * Typed HTTP API client for Quick-Collab `@Agent` group-style collaboration.
 * Uses pod-sticky `?serverId=` routing on daemon-dependent endpoints.
 */
import {
  QUICK_COLLAB_API_PATH,
  type QuickCollabAgentDto,
  type QuickCollabCandidatesResponse,
  type QuickCollabSendRequest,
  type QuickCollabSendResponse,
} from '@shared/quick-collab-agents.js';
import { ORG_UNIT_SYNC_QUICK_COLLAB_API_PATH } from '@shared/org-units.js';
import { relayApiFetch } from '../multi-relay.js';

export interface QuickCollabRequestOptions {
  /** External relay origin owning this window; omitted/null routes to the primary relay. */
  relayOrigin?: string | null;
  /** Explicit account scope for companion/annotated windows on the primary relay. */
  accountUserId?: string | null;
}

function buildRequestInit(
  base: RequestInit | undefined,
  opts: QuickCollabRequestOptions | undefined,
): RequestInit & { accountUserId?: string | null } {
  return {
    ...(base ?? {}),
    ...(opts?.accountUserId !== undefined ? { accountUserId: opts.accountUserId } : {}),
  };
}

export interface AddQuickCollabAgentInput {
  hostServerId: string;
  hostSessionKey: string;
  targetServerId: string;
  targetSessionKey: string;
  customAlias?: string | null;
}

export interface UpdateQuickCollabAgentInput {
  customAlias?: string | null;
  sortOrder?: number;
}

export type SendQuickCollabMessageInput = QuickCollabSendRequest;

export async function closeQuickCollabThread(
  threadId: string,
  opts?: QuickCollabRequestOptions & { serverId?: string; closedReason?: string },
): Promise<{ ok: boolean; threadId: string; status: string; closedAt: number }> {
  const qs = opts?.serverId ? `?${new URLSearchParams({ serverId: opts.serverId }).toString()}` : '';
  return relayApiFetch<{ ok: boolean; threadId: string; status: string; closedAt: number }>(
    opts?.relayOrigin,
    `${QUICK_COLLAB_API_PATH}/threads/${encodeURIComponent(threadId)}/close${qs}`,
    buildRequestInit({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts?.closedReason ? { closedReason: opts.closedReason } : {}),
    }, opts),
  );
}

export async function listQuickCollabAgentsWithMeta(
  hostServerId: string,
  hostSessionKey: string,
  opts?: QuickCollabRequestOptions,
): Promise<{ agents: QuickCollabAgentDto[]; syncableSubDeptCount: number }> {
  const params = new URLSearchParams({ hostServerId, hostSessionKey });
  const res = await relayApiFetch<{ agents?: QuickCollabAgentDto[]; syncableSubDeptCount?: number }>(
    opts?.relayOrigin,
    `${QUICK_COLLAB_API_PATH}/agents?${params.toString()}`,
    buildRequestInit(undefined, opts),
  );
  return {
    agents: Array.isArray(res?.agents) ? res.agents : [],
    syncableSubDeptCount: typeof res?.syncableSubDeptCount === 'number' && Number.isFinite(res.syncableSubDeptCount)
      ? Math.max(0, Math.floor(res.syncableSubDeptCount))
      : 0,
  };
}

export async function listQuickCollabAgents(
  hostServerId: string,
  hostSessionKey: string,
  opts?: QuickCollabRequestOptions,
): Promise<QuickCollabAgentDto[]> {
  const res = await listQuickCollabAgentsWithMeta(hostServerId, hostSessionKey, opts);
  return res.agents;
}

export async function listQuickCollabCandidates(
  hostServerId: string,
  hostSessionKey: string,
  opts?: QuickCollabRequestOptions,
): Promise<QuickCollabCandidatesResponse> {
  const params = new URLSearchParams({ hostServerId, hostSessionKey });
  const res = await relayApiFetch<Partial<QuickCollabCandidatesResponse>>(
    opts?.relayOrigin,
    `${QUICK_COLLAB_API_PATH}/candidates?${params.toString()}`,
    buildRequestInit(undefined, opts),
  );
  return {
    currentSubs: Array.isArray(res?.currentSubs) ? res.currentSubs : [],
    sameServer: Array.isArray(res?.sameServer) ? res.sameServer : [],
    remoteServers: Array.isArray(res?.remoteServers) ? res.remoteServers : [],
  };
}

export async function addQuickCollabAgent(
  input: AddQuickCollabAgentInput,
  opts?: QuickCollabRequestOptions,
): Promise<{ agent: QuickCollabAgentDto; duplicated?: boolean; count?: number }> {
  return relayApiFetch<{ agent: QuickCollabAgentDto; duplicated?: boolean; count?: number }>(
    opts?.relayOrigin,
    `${QUICK_COLLAB_API_PATH}/agents`,
    buildRequestInit({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }, opts),
  );
}

export async function updateQuickCollabAgent(
  id: string,
  patch: UpdateQuickCollabAgentInput,
  opts?: QuickCollabRequestOptions,
): Promise<{ agent: QuickCollabAgentDto }> {
  return relayApiFetch<{ agent: QuickCollabAgentDto }>(
    opts?.relayOrigin,
    `${QUICK_COLLAB_API_PATH}/agents/${encodeURIComponent(id)}`,
    buildRequestInit({
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }, opts),
  );
}

export async function removeQuickCollabAgent(
  id: string,
  opts?: QuickCollabRequestOptions,
): Promise<{ ok: boolean; id: string }> {
  return relayApiFetch<{ ok: boolean; id: string }>(
    opts?.relayOrigin,
    `${QUICK_COLLAB_API_PATH}/agents/${encodeURIComponent(id)}`,
    buildRequestInit({ method: 'DELETE' }, opts),
  );
}

export async function syncOrgUnitQuickCollab(
  hostServerId: string,
  hostSessionKey: string,
  opts?: QuickCollabRequestOptions,
): Promise<{ ok: boolean; addedCount: number; skippedDismissed: number; skippedMissing: number }> {
  const qs = `?${new URLSearchParams({ serverId: hostServerId }).toString()}`;
  return relayApiFetch<{ ok: boolean; addedCount: number; skippedDismissed: number; skippedMissing: number }>(
    opts?.relayOrigin,
    `${ORG_UNIT_SYNC_QUICK_COLLAB_API_PATH}${qs}`,
    buildRequestInit({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostServerId, hostSessionKey }),
    }, opts),
  );
}

/**
 * Send a leading-`@` quick-collab message concurrently to 1–5 targets.
 * Carries `?serverId=<hostServerId>` for pod-sticky daemon delivery.
 */
export async function sendQuickCollabMessage(
  input: SendQuickCollabMessageInput,
  opts?: QuickCollabRequestOptions,
): Promise<QuickCollabSendResponse> {
  const params = new URLSearchParams({ serverId: input.hostServerId });
  return relayApiFetch<QuickCollabSendResponse>(
    opts?.relayOrigin,
    `${QUICK_COLLAB_API_PATH}/send?${params.toString()}`,
    buildRequestInit({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }, opts),
  );
}
