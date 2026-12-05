import type { EnterpriseUserSummary } from './enterprise-contract.js';

export const MAX_MULTI_ACCOUNTS = 5;

export type CompanionAccountSource = 'slot' | 'plugin';

export interface SavedAccountInfo {
  userId: string;
  username: string | null;
  displayName: string | null;
  isActive: boolean;
  enterprise?: EnterpriseUserSummary | null;
}

export interface CompanionAccountInfo {
  userId: string;
  username: string | null;
  displayName: string | null;
  source: CompanionAccountSource;
  kind?: string;
  badgeLabel?: string;
  enterprise?: EnterpriseUserSummary | null;
}

export interface AccountsListResponse {
  accounts: SavedAccountInfo[];
  companionAccounts?: CompanionAccountInfo[];
  maxAccounts: number;
}

export interface CompanionTokenEntry {
  userId: string;
  token: string;
  expiresAt: number;
  source: CompanionAccountSource;
}

export interface CompanionTokensRequest {
  targetUserIds?: string[];
}

export interface CompanionTokensResponse {
  tokens: Record<string, CompanionTokenEntry>;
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
