import {
  RECENT_TOPICS_API_PATH,
  type RecentTopicListResponse,
  type RecentTopicRecord,
  type RecentTopicScope,
  type UpdateRecentTopicInput,
} from '@shared/recent-topics.js';
import { apiFetch } from '../api.js';

export interface FetchRecentTopicsParams {
  scope?: RecentTopicScope;
  serverId?: string | null;
  sessionName?: string | null;
  q?: string;
  includeArchived?: boolean;
  page?: number;
  pageSize?: number;
}

export async function fetchRecentTopics(
  params: FetchRecentTopicsParams = {},
): Promise<RecentTopicListResponse> {
  const query = new URLSearchParams();
  if (params.scope) query.set('scope', params.scope);
  if (params.serverId) query.set('serverId', params.serverId);
  if (params.sessionName) query.set('sessionName', params.sessionName);
  const trimmedQ = params.q?.trim();
  if (trimmedQ) query.set('q', trimmedQ);
  if (params.includeArchived) query.set('includeArchived', 'true');
  if (params.page && params.page > 0) query.set('page', String(params.page));
  if (params.pageSize && params.pageSize > 0) query.set('pageSize', String(params.pageSize));
  const qs = query.toString();
  return apiFetch<RecentTopicListResponse>(qs ? `${RECENT_TOPICS_API_PATH}?${qs}` : RECENT_TOPICS_API_PATH);
}

export async function updateRecentTopic(
  id: string,
  patch: UpdateRecentTopicInput,
): Promise<RecentTopicRecord> {
  const res = await apiFetch<{ topic: RecentTopicRecord }>(
    `${RECENT_TOPICS_API_PATH}/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  );
  return res.topic;
}

export async function deleteRecentTopic(id: string): Promise<boolean> {
  const res = await apiFetch<{ deleted?: boolean }>(
    `${RECENT_TOPICS_API_PATH}/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return Boolean(res.deleted);
}
