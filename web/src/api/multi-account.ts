import type { AccountsListResponse, CompanionTokensResponse, SwitchAccountResponse } from '@shared/multi-account.js';
import {
  apiFetch,
  fetchCompanionTokens as fetchCompanionTokensFromApi,
  mergeCompanionCloudDocOwners,
  syncWebCookieUserMarker,
} from '../api.js';

export { mergeCompanionCloudDocOwners, syncWebCookieUserMarker };

export async function fetchAuthAccounts(): Promise<AccountsListResponse> {
  return apiFetch<AccountsListResponse>('/api/auth/accounts', { skipAuthExpired: true });
}

export async function fetchCompanionTokens(targetUserIds?: string[]): Promise<CompanionTokensResponse> {
  return fetchCompanionTokensFromApi(targetUserIds);
}

export async function switchAuthAccount(userId: string): Promise<SwitchAccountResponse> {
  return apiFetch<SwitchAccountResponse>('/api/auth/switch-account', {
    method: 'POST',
    body: JSON.stringify({ userId }),
    expectedUserId: null,
    skipAuthExpired: true,
  });
}

export async function logoutAuthAccount(
  options?: { all?: boolean; userId?: string },
): Promise<{ ok: boolean; remainingAccounts?: number }> {
  return apiFetch<{ ok: boolean; remainingAccounts?: number }>('/api/auth/logout', {
    method: 'POST',
    skipAuthExpired: true,
    ...(options ? { body: JSON.stringify(options) } : {}),
  });
}
