import type { AccountsListResponse, CompanionTokensResponse, SwitchAccountResponse } from '@shared/multi-account.js';
import { apiFetch, setCompanionTokenEntries, syncWebCookieUserMarker } from '../api.js';

export { syncWebCookieUserMarker };

export async function fetchAuthAccounts(): Promise<AccountsListResponse> {
  return apiFetch<AccountsListResponse>('/api/auth/accounts', { skipAuthExpired: true });
}

export async function fetchCompanionTokens(targetUserIds?: string[]): Promise<CompanionTokensResponse> {
  const res = await apiFetch<CompanionTokensResponse>('/api/auth/companion-tokens', {
    method: 'POST',
    body: JSON.stringify(targetUserIds ? { targetUserIds } : {}),
    skipAuthExpired: true,
  });
  setCompanionTokenEntries(res.tokens ?? {}, { replace: !targetUserIds });
  return res;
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
