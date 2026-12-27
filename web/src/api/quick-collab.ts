/**
 * Typed HTTP API client for Quick-Collab `@Agent` group-style collaboration.
 * Uses pod-sticky `?serverId=` routing on daemon-dependent endpoints.
 */
import {
  QUICK_COLLAB_API_PATH,
  type QuickCollabAgentDto,
  type QuickCollabCandidatesResponse,
  type QuickCollabSendResponse,
  type QuickCollabSendTargetInput,
} from '@shared/quick-collab-agents.js';
import { apiFetch } from '../api.js';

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

export interface SendQuickCollabMessageInput {
  hostServerId: string;
  hostSessionKey: string;
  body: string;
  displayText?: string;
  targets: QuickCollabSendTargetInput[];
}

export async function listQuickCollabAgents(
  hostServerId: string,
  hostSessionKey: string,
): Promise<QuickCollabAgentDto[]> {
  const params = new URLSearchParams({ hostServerId, hostSessionKey });
  const res = await apiFetch<{ agents?: QuickCollabAgentDto[] }>(
    `${QUICK_COLLAB_API_PATH}/agents?${params.toString()}`,
  );
  return Array.isArray(res?.agents) ? res.agents : [];
}

export async function listQuickCollabCandidates(
  hostServerId: string,
  hostSessionKey: string,
): Promise<QuickCollabCandidatesResponse> {
  const params = new URLSearchParams({ hostServerId, hostSessionKey });
  const res = await apiFetch<Partial<QuickCollabCandidatesResponse>>(
    `${QUICK_COLLAB_API_PATH}/candidates?${params.toString()}`,
  );
  return {
    currentSubs: Array.isArray(res?.currentSubs) ? res.currentSubs : [],
    sameServer: Array.isArray(res?.sameServer) ? res.sameServer : [],
    remoteServers: Array.isArray(res?.remoteServers) ? res.remoteServers : [],
  };
}

export async function addQuickCollabAgent(
  input: AddQuickCollabAgentInput,
): Promise<{ agent: QuickCollabAgentDto; duplicated?: boolean; count?: number }> {
  return apiFetch<{ agent: QuickCollabAgentDto; duplicated?: boolean; count?: number }>(
    `${QUICK_COLLAB_API_PATH}/agents`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export async function updateQuickCollabAgent(
  id: string,
  patch: UpdateQuickCollabAgentInput,
): Promise<{ agent: QuickCollabAgentDto }> {
  return apiFetch<{ agent: QuickCollabAgentDto }>(
    `${QUICK_COLLAB_API_PATH}/agents/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  );
}

export async function removeQuickCollabAgent(id: string): Promise<{ ok: boolean; id: string }> {
  return apiFetch<{ ok: boolean; id: string }>(
    `${QUICK_COLLAB_API_PATH}/agents/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
}

/**
 * Send a leading-`@` quick-collab message concurrently to 1–5 targets.
 * Carries `?serverId=<hostServerId>` for pod-sticky daemon delivery.
 */
export async function sendQuickCollabMessage(
  input: SendQuickCollabMessageInput,
): Promise<QuickCollabSendResponse> {
  const params = new URLSearchParams({ serverId: input.hostServerId });
  return apiFetch<QuickCollabSendResponse>(
    `${QUICK_COLLAB_API_PATH}/send?${params.toString()}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}
