export const ENTERPRISE_DELEGATION_MSG = {
  DELEGATION: 'enterprise.delegation',
  RECEIPT: 'enterprise.delegation.receipt',
} as const;

export const ENTERPRISE_DELEGATION_IDEMPOTENCY_PREFIX = 'ee_dispatch:' as const;

export const ENTERPRISE_DELEGATION_ATTR_SOURCE = '__trustedDelegationSource' as const;
export const ENTERPRISE_DELEGATION_ATTR_DISPATCH_ID = '__trustedDispatchId' as const;
export const ENTERPRISE_DELEGATION_TRUSTED_SOURCE = 'ws_enterprise_delegation' as const;

export function isReservedEnterpriseDelegationKey(value: unknown): boolean {
  return typeof value === 'string' && value.trim().startsWith(ENTERPRISE_DELEGATION_IDEMPOTENCY_PREFIX);
}

export function isReservedTrustedDelegationAttrKey(key: string): boolean {
  return key === ENTERPRISE_DELEGATION_ATTR_SOURCE || key === ENTERPRISE_DELEGATION_ATTR_DISPATCH_ID;
}

export function buildEnterpriseDelegationIdempotencyKey(dispatchId: string): string {
  return `${ENTERPRISE_DELEGATION_IDEMPOTENCY_PREFIX}${dispatchId}`;
}

export function buildEnterpriseDelegationPairCreateEventId(project: string, dispatchId: string): string {
  return `mcp:pair-create:${project}:${buildEnterpriseDelegationIdempotencyKey(dispatchId)}`;
}

export interface EnterpriseDelegationPayload {
  dispatchId: string;
  projectName?: string;
  canonicalRepoId?: string | null;
  title: string;
  brief: string;
  workspace?: 'auto' | 'worktree' | 'dir' | 'none';
  executor?: string;
  auditor?: string;
  executorModel?: string;
  auditorModel?: string;
  executionPool?: 'primary' | 'economy';
  [key: string]: unknown;
}

export interface EnterpriseDelegationFrame {
  type: typeof ENTERPRISE_DELEGATION_MSG.DELEGATION;
  sessionName: string;
  delegation: EnterpriseDelegationPayload;
}

export interface EnterpriseDelegationReceipt {
  serverId: string;
  userId: string;
  dispatchId: string;
  project: string;
  taskId: string;
  brainSession: string;
  executorSession: string | null;
  auditorSession: string | null;
  pairStatus?: string;
  eventId?: string;
  receivedAt: number;
}

export interface EnterpriseDelegationReceiptPayload {
  dispatchId: string;
  project: string;
  taskId: string;
  brainSession: string;
  executorSession: string | null;
  auditorSession: string | null;
  pairStatus?: string;
  eventId?: string;
}

function cleanNonEmptyString(value: unknown, maxLen = 256): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

function cleanNullableString(value: unknown, maxLen = 256): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLen ? trimmed : undefined;
}

export function parseEnterpriseDelegationCommand(
  raw: unknown,
): { sessionName: string; delegation: EnterpriseDelegationPayload } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== ENTERPRISE_DELEGATION_MSG.DELEGATION) return null;
  const sessionName = cleanNonEmptyString(msg.sessionName, 256);
  const rawDelegation = msg.delegation;
  if (!sessionName || !rawDelegation || typeof rawDelegation !== 'object' || Array.isArray(rawDelegation)) {
    return null;
  }
  const d = rawDelegation as Record<string, unknown>;
  const dispatchId = cleanNonEmptyString(d.dispatchId, 256);
  const title = cleanNonEmptyString(d.title, 512);
  const brief = cleanNonEmptyString(d.brief, 200_000);
  if (!dispatchId || !title || !brief) return null;

  return {
    sessionName,
    delegation: {
      ...(d as Record<string, unknown>),
      dispatchId,
      title,
      brief,
    },
  };
}

export function parseEnterpriseDelegationReceiptPayload(
  raw: unknown,
): EnterpriseDelegationReceiptPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== ENTERPRISE_DELEGATION_MSG.RECEIPT) return null;

  const dispatchId = cleanNonEmptyString(msg.dispatchId, 256);
  const project = cleanNonEmptyString(msg.project, 256);
  const taskId = cleanNonEmptyString(msg.taskId, 256);
  const brainSession = cleanNonEmptyString(msg.brainSession, 256);
  const executorSession = cleanNullableString(msg.executorSession, 256);
  const auditorSession = cleanNullableString(msg.auditorSession, 256);
  if (
    !dispatchId
    || !project
    || !taskId
    || !brainSession
    || executorSession === undefined
    || auditorSession === undefined
  ) {
    return null;
  }

  const pairStatus = cleanNonEmptyString(msg.pairStatus, 64) ?? undefined;
  const eventId = cleanNonEmptyString(msg.eventId, 512) ?? undefined;

  return {
    dispatchId,
    project,
    taskId,
    brainSession,
    executorSession,
    auditorSession,
    ...(pairStatus ? { pairStatus } : {}),
    ...(eventId ? { eventId } : {}),
  };
}
