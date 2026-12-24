import {
  DELIVERABLES_API_PATH,
  type DeliverableFilterCategory,
  type DeliverableListResponse,
  type DeliverableRecord,
  type DeliverableScope,
  type RecordDeliverableInput,
  type UpdateDeliverableInput,
} from '@shared/deliverables.js';
import { apiFetch } from '../api.js';

export interface ListDeliverablesParams {
  scope?: DeliverableScope;
  serverId?: string | null;
  projectDir?: string | null;
  sessionName?: string | null;
  category?: DeliverableFilterCategory;
  pinnedOnly?: boolean;
  q?: string;
  page?: number;
  pageSize?: number;
}

export async function listDeliverables(params: ListDeliverablesParams = {}): Promise<DeliverableListResponse> {
  const query = new URLSearchParams();
  if (params.scope) query.set('scope', params.scope);
  if (params.serverId) query.set('serverId', params.serverId);
  if (params.projectDir) query.set('projectDir', params.projectDir);
  if (params.sessionName) query.set('sessionName', params.sessionName);
  if (params.category) query.set('category', params.category);
  if (params.pinnedOnly) query.set('pinnedOnly', 'true');
  const trimmedQ = params.q?.trim();
  if (trimmedQ) query.set('q', trimmedQ);
  if (params.page && params.page > 0) query.set('page', String(params.page));
  if (params.pageSize && params.pageSize > 0) query.set('pageSize', String(params.pageSize));
  const qs = query.toString();
  return apiFetch<DeliverableListResponse>(qs ? `${DELIVERABLES_API_PATH}?${qs}` : DELIVERABLES_API_PATH);
}

export async function getDeliverable(id: string): Promise<DeliverableRecord> {
  const response = await apiFetch<{ deliverable: DeliverableRecord }>(
    `${DELIVERABLES_API_PATH}/${encodeURIComponent(id)}`,
  );
  return response.deliverable;
}

export async function recordDeliverable(
  input: RecordDeliverableInput,
): Promise<{ deliverable: DeliverableRecord; created: boolean }> {
  const routingServerId = input.serverId?.trim() || input.items?.find((it) => it.serverId?.trim())?.serverId?.trim();
  const path = routingServerId
    ? `${DELIVERABLES_API_PATH}?serverId=${encodeURIComponent(routingServerId)}`
    : DELIVERABLES_API_PATH;
  return apiFetch<{ deliverable: DeliverableRecord; created: boolean }>(path, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateDeliverable(
  id: string,
  patch: UpdateDeliverableInput,
): Promise<DeliverableRecord> {
  const response = await apiFetch<{ deliverable: DeliverableRecord }>(
    `${DELIVERABLES_API_PATH}/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  );
  return response.deliverable;
}

export async function deleteDeliverable(id: string): Promise<boolean> {
  const response = await apiFetch<{ deleted?: boolean }>(
    `${DELIVERABLES_API_PATH}/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return Boolean(response.deleted);
}
