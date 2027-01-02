import {
  SESSION_IDENTITY_API_PATH,
  type SessionIdentityProfile,
} from '@shared/session-identity.js';
import { ApiError, apiFetch } from '../api.js';

export type SessionIdentityHistoryScope = 'user' | 'project' | 'session';

export interface SessionIdentityHistoryEntry {
  id: number;
  scope: SessionIdentityHistoryScope;
  scopeKey: string;
  content?: string;
  preview?: string;
  contentLength?: number;
  contentHash: string;
  revision: number;
  source: 'web' | 'mcp';
  action: string;
  changeSummary: string | null;
  isDeleted: boolean;
  createdAt: number;
}

export interface SessionIdentityHistoryListResponse {
  scope: SessionIdentityHistoryScope;
  scopeKey: string;
  entries: SessionIdentityHistoryEntry[];
}

export interface SessionIdentityRestoreResult {
  restored: boolean;
  deleted: boolean;
  profile: SessionIdentityProfile | null;
  previousHistoryId: number | null;
  revision?: number;
  updatedAt?: number;
}

export interface SessionIdentityHistoryErrorInfo {
  code: string | null;
  status: number | null;
  currentContentHash?: string | null;
  message: string;
}

export function parseIdentityHistoryError(err: unknown): SessionIdentityHistoryErrorInfo {
  if (err instanceof ApiError) {
    let currentContentHash: string | null | undefined;
    try {
      const parsed = JSON.parse(err.body) as { currentContentHash?: unknown };
      if (parsed.currentContentHash === null) {
        currentContentHash = null;
      } else if (typeof parsed.currentContentHash === 'string') {
        currentContentHash = parsed.currentContentHash;
      }
    } catch {
      // Non-JSON body; fall back to ApiError fields.
    }
    return {
      code: err.code,
      status: err.status,
      ...(currentContentHash !== undefined ? { currentContentHash } : {}),
      message: err.serverMessage ?? err.code ?? err.message,
    };
  }
  return {
    code: null,
    status: null,
    message: err instanceof Error ? err.message : String(err),
  };
}

function buildHistoryUrl(input: {
  scope: SessionIdentityHistoryScope;
  scopeKey: string;
  serverId?: string;
  localOnly?: boolean;
  includeContent?: boolean;
  historyId?: number;
}): string {
  const params = new URLSearchParams();
  params.set('scope', input.scope);
  params.set('scopeKey', input.scope === 'user' ? '' : input.scopeKey);
  if (input.serverId?.trim()) {
    params.set('serverId', input.serverId.trim());
  }
  if (input.localOnly) {
    params.set('localOnly', 'true');
  }
  if (input.historyId !== undefined) {
    params.set('historyId', String(input.historyId));
  } else if (input.includeContent) {
    params.set('includeContent', '1');
  }
  return `${SESSION_IDENTITY_API_PATH}/history?${params.toString()}`;
}

export async function fetchSessionIdentityHistory(input: {
  scope: SessionIdentityHistoryScope;
  scopeKey: string;
  serverId?: string;
  localOnly?: boolean;
  includeContent?: boolean;
  accountUserId?: string | null;
}): Promise<SessionIdentityHistoryListResponse> {
  const response = await apiFetch<SessionIdentityHistoryListResponse>(buildHistoryUrl(input), {
    cache: 'no-store',
    ...(input.accountUserId !== undefined ? { accountUserId: input.accountUserId } : {}),
  });
  return {
    scope: response.scope,
    scopeKey: response.scopeKey,
    entries: Array.isArray(response.entries) ? response.entries : [],
  };
}

export async function fetchSessionIdentityHistoryEntry(input: {
  scope: SessionIdentityHistoryScope;
  scopeKey: string;
  historyId: number;
  serverId?: string;
  localOnly?: boolean;
  accountUserId?: string | null;
}): Promise<SessionIdentityHistoryEntry | null> {
  const response = await apiFetch<{ entry: SessionIdentityHistoryEntry | null }>(buildHistoryUrl(input), {
    cache: 'no-store',
    ...(input.accountUserId !== undefined ? { accountUserId: input.accountUserId } : {}),
  });
  return response.entry ?? null;
}

export async function restoreSessionIdentityFromHistory(input: {
  scope: SessionIdentityHistoryScope;
  scopeKey: string;
  historyId: number;
  serverId?: string;
  localOnly?: boolean;
  expectedContentHash?: string | null;
  accountUserId?: string | null;
}): Promise<SessionIdentityRestoreResult> {
  const serverParam = input.serverId?.trim()
    ? `?serverId=${encodeURIComponent(input.serverId.trim())}`
    : '';
  const body: Record<string, unknown> = {
    scope: input.scope,
    scopeKey: input.scope === 'user' ? '' : input.scopeKey,
    historyId: input.historyId,
  };
  if (input.localOnly) {
    body.localOnly = true;
  }
  if (input.expectedContentHash !== undefined) {
    body.expectedContentHash = input.expectedContentHash;
  }
  return apiFetch<SessionIdentityRestoreResult>(`${SESSION_IDENTITY_API_PATH}/restore${serverParam}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(input.accountUserId !== undefined ? { accountUserId: input.accountUserId } : {}),
  });
}
