import {
  IMPORTANT_MEMORY_API_PATH,
  IMPORTANT_MEMORY_STATUSES,
  type ImportantMemoryListResponse,
  type ImportantMemoryRecord,
  type ImportantMemoryScopeType,
  type ImportantMemorySimilarityHint,
  type ImportantMemoryTier,
} from '@shared/important-memory.js';
import { ApiError, apiFetch } from '../../api.js';

export interface SaveImportantMemoryRequest {
  scopeType: ImportantMemoryScopeType;
  scopeId?: string;
  title: string;
  content: string;
  category?: string;
  topicKey?: string | null;
  tier?: ImportantMemoryTier;
  locked?: boolean;
  expiresAt?: number | string | null;
  sourceDocId?: string | null;
  replacesIds?: string[];
  sharedSession?: boolean;
}

export interface UpdateImportantMemoryRequest {
  title?: string;
  content?: string;
  category?: string;
  topicKey?: string | null;
  tier?: ImportantMemoryTier;
  locked?: boolean;
  expiresAt?: number | string | null;
  scopeType?: ImportantMemoryScopeType;
  scopeId?: string;
  sharedSession?: boolean;
}

export interface ListImportantMemoriesQuery {
  scopeType?: ImportantMemoryScopeType;
  scopeId?: string;
  includeInherited?: boolean;
  orgUnitIds?: readonly string[];
  projectKey?: string | null;
  status?: 'active' | 'trashed';
  tier?: ImportantMemoryTier;
  category?: string;
  q?: string;
  sharedSession?: boolean;
  serverId?: string | null;
  accountUserId?: string | null;
  limit?: number;
  offset?: number;
}

export interface SaveImportantMemoryResponse {
  memory: ImportantMemoryRecord;
  revision: number;
  similarExisting?: ImportantMemorySimilarityHint[];
  supersededIds?: string[];
}

export interface UpdateImportantMemoryResponse {
  memory: ImportantMemoryRecord;
  revision: number;
}

export interface ImportantMemoryMutationOptions {
  serverId?: string | null;
  accountUserId?: string | null;
  sharedSession?: boolean;
}

type InvalidationListener = () => void;
const listeners = new Set<InvalidationListener>();

export function subscribeImportantMemoriesUpdated(listener: InvalidationListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyImportantMemoriesUpdated(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore individual subscriber errors.
    }
  }
}

function formatApiError(err: unknown): Error {
  if (err instanceof ApiError) {
    return new Error(err.message || `HTTP ${err.status}`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

function buildExpectedUserOption(accountUserId?: string | null): { expectedUserId?: string } {
  const clean = accountUserId?.trim();
  return clean ? { expectedUserId: clean } : {};
}

export async function fetchImportantMemories(
  query: ListImportantMemoriesQuery,
): Promise<ImportantMemoryListResponse> {
  const params = new URLSearchParams();
  if (query.serverId) params.set('serverId', query.serverId);
  if (query.scopeType) params.set('scopeType', query.scopeType);
  if (query.scopeId !== undefined && query.scopeId !== '') params.set('scopeId', query.scopeId);
  if (query.includeInherited) params.set('includeInherited', '1');
  if (query.orgUnitIds && query.orgUnitIds.length > 0) params.set('orgUnitIds', query.orgUnitIds.join(','));
  if (query.projectKey) params.set('projectKey', query.projectKey);
  params.set('status', query.status ?? IMPORTANT_MEMORY_STATUSES.ACTIVE);
  if (query.tier) params.set('tier', query.tier);
  if (query.category) params.set('category', query.category);
  if (query.q?.trim()) params.set('q', query.q.trim());
  if (query.sharedSession) params.set('sharedSession', '1');
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.offset !== undefined) params.set('offset', String(query.offset));
  try {
    return await apiFetch<ImportantMemoryListResponse>(`${IMPORTANT_MEMORY_API_PATH}?${params.toString()}`, {
      method: 'GET',
      ...buildExpectedUserOption(query.accountUserId),
    });
  } catch (err) {
    throw formatApiError(err);
  }
}

/**
 * Fetch ALL active records across pages for an accurate combined budget bar,
 * independent of the visible list's pagination, filters, or `showInherited`.
 */
export async function fetchAllActiveImportantMemories(
  query: Omit<ListImportantMemoriesQuery, 'status' | 'tier' | 'q' | 'limit' | 'offset'>,
): Promise<ImportantMemoryRecord[]> {
  const pageSize = 200;
  const maxPages = 1_000;
  const collected: ImportantMemoryRecord[] = [];
  let offset = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const resp = await fetchImportantMemories({
      ...query,
      status: IMPORTANT_MEMORY_STATUSES.ACTIVE,
      limit: pageSize,
      offset,
    }) as ImportantMemoryListResponse & { hasMore?: boolean; nextOffset?: number | null };
    const rows = Array.isArray(resp.memories) ? resp.memories : [];
    collected.push(...rows);
    if (resp.hasMore === true) {
      if (typeof resp.nextOffset === 'number' && resp.nextOffset > offset) {
        offset = resp.nextOffset;
        continue;
      }
      if (rows.length > 0 && resp.nextOffset === undefined) {
        offset += rows.length;
        continue;
      }
      throw new Error('important_memory_budget_cursor_invalid');
    }
    if (resp.hasMore === false || rows.length < pageSize) {
      return collected;
    }
    offset += rows.length;
  }
  throw new Error('important_memory_budget_pagination_limit_exceeded');
}

export async function createImportantMemory(
  payload: SaveImportantMemoryRequest,
  serverIdOrOpts?: string | null | ImportantMemoryMutationOptions,
): Promise<SaveImportantMemoryResponse> {
  const opts: ImportantMemoryMutationOptions = typeof serverIdOrOpts === 'object' && serverIdOrOpts !== null
    ? serverIdOrOpts
    : { serverId: serverIdOrOpts };
  const qs = opts.serverId ? `?serverId=${encodeURIComponent(opts.serverId)}` : '';
  const body = opts.sharedSession ? { ...payload, sharedSession: true } : payload;
  try {
    const data = await apiFetch<SaveImportantMemoryResponse>(`${IMPORTANT_MEMORY_API_PATH}${qs}`, {
      method: 'POST',
      body: JSON.stringify(body),
      ...buildExpectedUserOption(opts.accountUserId),
    });
    notifyImportantMemoriesUpdated();
    return data;
  } catch (err) {
    throw formatApiError(err);
  }
}

export async function patchImportantMemory(
  id: string,
  payload: UpdateImportantMemoryRequest,
  serverIdOrOpts?: string | null | ImportantMemoryMutationOptions,
): Promise<UpdateImportantMemoryResponse> {
  const opts: ImportantMemoryMutationOptions = typeof serverIdOrOpts === 'object' && serverIdOrOpts !== null
    ? serverIdOrOpts
    : { serverId: serverIdOrOpts };
  const qs = opts.serverId ? `?serverId=${encodeURIComponent(opts.serverId)}` : '';
  const body = opts.sharedSession ? { ...payload, sharedSession: true } : payload;
  try {
    const data = await apiFetch<UpdateImportantMemoryResponse>(`${IMPORTANT_MEMORY_API_PATH}/${encodeURIComponent(id)}${qs}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
      ...buildExpectedUserOption(opts.accountUserId),
    });
    notifyImportantMemoriesUpdated();
    return data;
  } catch (err) {
    throw formatApiError(err);
  }
}

export async function deleteImportantMemoryApi(
  id: string,
  options?: { permanent?: boolean; serverId?: string | null; accountUserId?: string | null; sharedSession?: boolean },
): Promise<void> {
  const params = new URLSearchParams();
  if (options?.serverId) params.set('serverId', options.serverId);
  if (options?.permanent) params.set('permanent', '1');
  if (options?.sharedSession) params.set('sharedSession', '1');
  const qs = params.toString() ? `?${params.toString()}` : '';
  try {
    await apiFetch(`${IMPORTANT_MEMORY_API_PATH}/${encodeURIComponent(id)}${qs}`, {
      method: 'DELETE',
      ...buildExpectedUserOption(options?.accountUserId),
    });
    notifyImportantMemoriesUpdated();
  } catch (err) {
    throw formatApiError(err);
  }
}

export async function restoreImportantMemoryApi(
  id: string,
  serverIdOrOpts?: string | null | ImportantMemoryMutationOptions,
): Promise<UpdateImportantMemoryResponse> {
  const opts: ImportantMemoryMutationOptions = typeof serverIdOrOpts === 'object' && serverIdOrOpts !== null
    ? serverIdOrOpts
    : { serverId: serverIdOrOpts };
  const params = new URLSearchParams();
  if (opts.serverId) params.set('serverId', opts.serverId);
  if (opts.sharedSession) params.set('sharedSession', '1');
  const qs = params.toString() ? `?${params.toString()}` : '';
  try {
    const data = await apiFetch<UpdateImportantMemoryResponse>(`${IMPORTANT_MEMORY_API_PATH}/${encodeURIComponent(id)}/restore${qs}`, {
      method: 'POST',
      ...buildExpectedUserOption(opts.accountUserId),
    });
    notifyImportantMemoriesUpdated();
    return data;
  } catch (err) {
    throw formatApiError(err);
  }
}
