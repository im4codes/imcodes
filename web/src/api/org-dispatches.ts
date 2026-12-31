import {
  ORG_DISPATCH_API_PATH,
  type OrgDispatchRecord,
  type OrgDispatchStatus,
} from '@shared/org-dispatches.js';
import { apiFetch } from '../api.js';

export interface ListOrgDispatchesParams {
  serverId?: string | null;
  status?: OrgDispatchStatus;
  targetUnitId?: string;
  fromUnitId?: string;
  dispatchId?: string;
  limit?: number;
}

export async function fetchOrgDispatches(
  params: ListOrgDispatchesParams = {},
): Promise<OrgDispatchRecord[]> {
  const qs = new URLSearchParams();
  if (params.serverId?.trim()) qs.set('serverId', params.serverId.trim());
  if (params.status) qs.set('status', params.status);
  if (params.targetUnitId?.trim()) qs.set('targetUnitId', params.targetUnitId.trim());
  if (params.fromUnitId?.trim()) qs.set('fromUnitId', params.fromUnitId.trim());
  if (params.dispatchId?.trim()) qs.set('dispatchId', params.dispatchId.trim());
  if (typeof params.limit === 'number' && Number.isFinite(params.limit)) {
    qs.set('limit', String(Math.max(1, Math.floor(params.limit))));
  }
  const encoded = qs.toString();
  const path = encoded ? `${ORG_DISPATCH_API_PATH}?${encoded}` : ORG_DISPATCH_API_PATH;
  const res = await apiFetch<{ dispatches?: OrgDispatchRecord[] }>(path, { method: 'GET' });
  return Array.isArray(res.dispatches) ? res.dispatches : [];
}
