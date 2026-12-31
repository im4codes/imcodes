/**
 * Pod-sticky Web API client for Quick-Collab external-session human approvals.
 * Always passes `?serverId=` so multi-pod deployments route directly to the host daemon's pod.
 */
import {
  QUICK_COLLAB_ADD_APPROVAL_API_PATH,
  type QuickCollabAddApprovalRecord,
} from '@shared/quick-collab-approvals.js';
import { relayApiFetch } from '../multi-relay.js';

function withServerId(path: string, serverId?: string | null): string {
  if (!serverId) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}serverId=${encodeURIComponent(serverId)}`;
}

export interface QuickCollabAddApprovalRequestOptions {
  serverId?: string | null;
  relayOrigin?: string | null;
  accountUserId?: string | null;
}

function accountOption(options?: QuickCollabAddApprovalRequestOptions): { accountUserId?: string | null } {
  return options && options.accountUserId !== undefined
    ? { accountUserId: options.accountUserId }
    : {};
}

export async function listQuickCollabAddApprovals(
  hostServerId: string,
  hostSessionKey: string,
  options?: QuickCollabAddApprovalRequestOptions,
): Promise<QuickCollabAddApprovalRecord[]> {
  const params = new URLSearchParams({
    hostServerId,
    hostSessionKey,
  });
  const effectiveServerId = options?.serverId ?? hostServerId;
  if (effectiveServerId) params.set('serverId', effectiveServerId);
  const path = `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}?${params.toString()}`;
  const res = await relayApiFetch<{ approvals: QuickCollabAddApprovalRecord[] }>(
    options?.relayOrigin,
    path,
    accountOption(options),
  );
  return Array.isArray(res?.approvals) ? res.approvals : [];
}

export async function approveQuickCollabAddApproval(
  approvalId: string,
  options?: QuickCollabAddApprovalRequestOptions,
): Promise<QuickCollabAddApprovalRecord> {
  const path = withServerId(
    `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${encodeURIComponent(approvalId)}/approve`,
    options?.serverId,
  );
  const res = await relayApiFetch<{ approval: QuickCollabAddApprovalRecord }>(
    options?.relayOrigin,
    path,
    {
      method: 'POST',
      body: JSON.stringify({}),
      ...accountOption(options),
    },
  );
  return res.approval;
}

export async function rejectQuickCollabAddApproval(
  approvalId: string,
  options?: QuickCollabAddApprovalRequestOptions,
): Promise<QuickCollabAddApprovalRecord> {
  const path = withServerId(
    `${QUICK_COLLAB_ADD_APPROVAL_API_PATH}/${encodeURIComponent(approvalId)}/reject`,
    options?.serverId,
  );
  const res = await relayApiFetch<{ approval: QuickCollabAddApprovalRecord }>(
    options?.relayOrigin,
    path,
    {
      method: 'POST',
      body: JSON.stringify({}),
      ...accountOption(options),
    },
  );
  return res.approval;
}
