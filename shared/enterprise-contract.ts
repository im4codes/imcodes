export type EnterpriseMemberRole = 'owner' | 'admin' | 'member';
export type EnterpriseEdition = 'public' | 'enterprise';

export interface EnterpriseUserSummary {
  enterpriseId: string;
  enterpriseName: string;
  slug: string;
  role: EnterpriseMemberRole;
  managedDepartmentIds?: string[];
}

export interface PasswordChangeRequest {
  oldPassword?: string;
  newPassword: string;
  emailCode?: string;
  native?: boolean;
}

export interface PasswordChangeResponse {
  ok: true;
  apiKey?: string;
  keyId?: string;
  userId?: string;
}

export interface ClientUserMeResponse {
  id: string;
  username: string | null;
  display_name: string | null;
  email?: string | null;
  email_verified?: boolean;
  is_admin: boolean;
  status: string;
  has_password: boolean;
  password_must_change?: boolean;
  scope?: 'doc_collaborator' | null;
  r2RelayEnabled?: boolean;
  httpFileRelayEnabled?: boolean;
  enterprise?: EnterpriseUserSummary | null;
}

export function normalizeEnterpriseEdition(raw: unknown): EnterpriseEdition | null {
  if (raw === 'public' || raw === 'enterprise') return raw;
  return null;
}
