import type { AccountsListResponse, SwitchAccountResponse } from '@shared/multi-account.js';
import { apiFetch } from '../api.js';

export async function fetchAuthAccounts(): Promise<AccountsListResponse> {
  return apiFetch<AccountsListResponse>('/api/auth/accounts');
}

export async function switchAuthAccount(targetUserId: string): Promise<SwitchAccountResponse> {
  return apiFetch<SwitchAccountResponse>('/api/auth/switch-account', {
    method: 'POST',
    body: JSON.stringify({ targetUserId }),
  });
}

export async function logoutAuthAccount(
  options?: { all?: boolean; userId?: string },
): Promise<{ ok: boolean; remainingAccounts?: number }> {
  return apiFetch<{ ok: boolean; remainingAccounts?: number }>('/api/auth/logout', {
    method: 'POST',
    ...(options ? { body: JSON.stringify(options) } : {}),
  });
}
