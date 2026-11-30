import type { EnterpriseUserSummary } from './enterprise-contract.js';

export const MAX_MULTI_ACCOUNTS = 5;

export interface SavedAccountInfo {
  userId: string;
  username: string | null;
  displayName: string | null;
  isActive: boolean;
  enterprise?: EnterpriseUserSummary | null;
}

export interface AccountsListResponse {
  accounts: SavedAccountInfo[];
  maxAccounts: number;
}

export interface SwitchAccountRequest {
  userId: string;
}

export interface SwitchAccountResponse {
  ok: true;
  user: {
    id: string;
    username: string | null;
    displayName: string | null;
    enterprise?: EnterpriseUserSummary | null;
  };
}
