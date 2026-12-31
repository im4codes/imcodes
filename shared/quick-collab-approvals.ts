/**
 * Shared protocol constants, validation, snapshot monotonicity guard, and DTO
 * types for Quick-Collab external-session human approval cards across server,
 * daemon, and web/mobile clients.
 */

export const QUICK_COLLAB_ADD_APPROVAL_API_PATH = '/api/quick-collab/approvals' as const;
export const QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT = 'quick_collab.add_approval' as const;
export const QUICK_COLLAB_ADD_APPROVAL_WS_MSG = 'quick_collab.add_approval_updated' as const;

export const QUICK_COLLAB_ADD_APPROVAL_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  EXPIRED: 'expired',
} as const);
export type QuickCollabAddApprovalStatus =
  (typeof QUICK_COLLAB_ADD_APPROVAL_STATUS)[keyof typeof QUICK_COLLAB_ADD_APPROVAL_STATUS];

export const QUICK_COLLAB_ADD_APPROVAL_LIMITS = Object.freeze({
  MAX_REASON_CHARS: 240,
  TTL_MS: 30 * 60 * 1000,
} as const);

export const QUICK_COLLAB_ADD_APPROVAL_ERRORS = Object.freeze({
  NOT_FOUND: 'quick_collab_approval_not_found',
  FORBIDDEN: 'quick_collab_approval_forbidden',
  ALREADY_DECIDED: 'quick_collab_approval_already_decided',
  EXPIRED: 'quick_collab_approval_expired',
  HUMAN_AUTH_REQUIRED: 'quick_collab_approval_human_auth_required',
  INVALID_REQUEST: 'quick_collab_approval_invalid_request',
} as const);
export type QuickCollabAddApprovalErrorCode =
  (typeof QUICK_COLLAB_ADD_APPROVAL_ERRORS)[keyof typeof QUICK_COLLAB_ADD_APPROVAL_ERRORS];

export interface QuickCollabAddApprovalRecord {
  id: string;
  hostServerId: string;
  hostServerName: string | null;
  hostSessionKey: string;
  hostLabel: string | null;
  targetServerId: string;
  targetServerName: string | null;
  targetSessionKey: string;
  targetKind: 'main' | 'sub';
  targetProjectName: string | null;
  targetLabel: string | null;
  customAlias: string | null;
  reason: string | null;
  status: QuickCollabAddApprovalStatus;
  version: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  decidedAt: number | null;
  decidedBy: string | null;
}

export interface QuickCollabAddApprovalUpdatedFrame {
  type: typeof QUICK_COLLAB_ADD_APPROVAL_WS_MSG;
  approval: QuickCollabAddApprovalRecord;
}

export function quickCollabAddApprovalTimelineEventId(approvalId: string): string {
  return `qcaa:${approvalId}`;
}

export function quickCollabAddApprovalWakeupBatchId(approvalId: string): string {
  return `wakeup:qc_approval:${approvalId}`;
}

export function validateQuickCollabAddApprovalReason(
  raw: unknown,
): { ok: true; reason: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, reason: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, message: 'reason must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, reason: null };
  }
  if ([...trimmed].length > QUICK_COLLAB_ADD_APPROVAL_LIMITS.MAX_REASON_CHARS) {
    return {
      ok: false,
      message: `reason must be at most ${QUICK_COLLAB_ADD_APPROVAL_LIMITS.MAX_REASON_CHARS} characters`,
    };
  }
  return { ok: true, reason: trimmed };
}

function isTerminalStatus(status: QuickCollabAddApprovalStatus): boolean {
  return status !== QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING;
}

/**
 * Monotonic snapshot guard shared across daemon and clients so stale or
 * out-of-order approval card frames can never revert a decided approval to pending.
 */
export function shouldAcceptQuickCollabAddApprovalSnapshot(
  current: QuickCollabAddApprovalRecord | null | undefined,
  incoming: QuickCollabAddApprovalRecord | null | undefined,
): boolean {
  if (!incoming || typeof incoming.id !== 'string' || !incoming.id.trim()) return false;
  if (!current) return true;
  if (incoming.id !== current.id) return false;
  if (incoming.version !== current.version) return incoming.version > current.version;
  const curTerm = isTerminalStatus(current.status);
  const nextTerm = isTerminalStatus(incoming.status);
  if (curTerm !== nextTerm) return nextTerm;
  return incoming.updatedAt > current.updatedAt;
}

export function hasRenderableQuickCollabAddApprovalPayload(
  payload: unknown,
): payload is { approval: QuickCollabAddApprovalRecord } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const approval = (payload as { approval?: unknown }).approval;
  if (!approval || typeof approval !== 'object' || Array.isArray(approval)) return false;
  const rec = approval as Partial<QuickCollabAddApprovalRecord>;
  return (
    typeof rec.id === 'string' && rec.id.trim().length > 0
    && typeof rec.hostSessionKey === 'string' && rec.hostSessionKey.trim().length > 0
    && typeof rec.targetSessionKey === 'string' && rec.targetSessionKey.trim().length > 0
    && (
      rec.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING
      || rec.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED
      || rec.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED
      || rec.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED
    )
  );
}

export function formatQuickCollabAddApprovalDecisionNotice(
  approval: QuickCollabAddApprovalRecord,
): string {
  const targetLabel = approval.targetLabel || approval.targetSessionKey;
  const serverLabel = approval.targetServerName || approval.targetServerId;
  const aliasPart = approval.customAlias ? ` (alias: ${approval.customAlias})` : '';
  if (approval.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED) {
    return `[Quick-Collab Approval Approved] User approved adding external session ${targetLabel} (${serverLabel} / ${approval.targetSessionKey})${aliasPart}. It is now pinned in your quick-collab roster and ready to @-mention.`;
  }
  if (approval.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED) {
    return `[Quick-Collab Approval Rejected] User rejected adding external session ${targetLabel} (${serverLabel} / ${approval.targetSessionKey}). Do NOT retry requesting this external session; create your own dedicated sub-session with a real session identity via session_create(kind="sub", label=..., identity="...", pin=true) instead.`;
  }
  return `[Quick-Collab Approval Expired] Request to add external session ${targetLabel} (${serverLabel} / ${approval.targetSessionKey}) expired without user approval.`;
}
