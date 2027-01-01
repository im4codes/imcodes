import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  QUICK_COLLAB_ERRORS,
  QUICK_COLLAB_TARGET_KINDS,
} from '@shared/quick-collab-agents.js';
import {
  decodeSanitizedProjectSlug,
  formatReadableSessionDisplayName,
} from '@shared/sanitize-project-name.js';
import {
  QUICK_COLLAB_ADD_APPROVAL_ERRORS,
  QUICK_COLLAB_ADD_APPROVAL_STATUS,
  QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
  shouldAcceptQuickCollabAddApprovalSnapshot,
  type QuickCollabAddApprovalRecord,
  type QuickCollabAddApprovalStatus,
  type QuickCollabAddApprovalUpdatedFrame,
} from '@shared/quick-collab-approvals.js';
import { ApiError } from '../api.js';
import {
  approveQuickCollabAddApproval,
  listQuickCollabAddApprovals,
  rejectQuickCollabAddApproval,
} from '../api/quick-collab-approvals.js';
import { normalizeRelayOrigin } from '../multi-relay.js';
import {
  getQuickCollabAddApprovalUpdate,
  setQuickCollabAddApprovalUpdate,
  useQuickCollabAddApprovalUpdate,
} from '../stores/quick-collab-add-approval-store.js';

export interface QuickCollabAddApprovalWsLike {
  onMessage?: (handler: (msg: unknown) => void) => () => void;
  getExternalRelayOrigin?: () => string | null | undefined;
  getExplicitAccountUserId?: () => string | null | undefined;
  getAccountUserId?: () => string | null | undefined;
}

export interface QuickCollabAddApprovalCardProps {
  eventId: string;
  initialApproval: QuickCollabAddApprovalRecord;
  serverId?: string | null;
  relayOrigin?: string | null;
  accountUserId?: string | null;
  accountReady?: boolean;
  ws?: QuickCollabAddApprovalWsLike | null;
  ts?: number;
}

function extractApprovalErrorCode(err: unknown): string | null {
  if (err instanceof ApiError) {
    return err.errorCode ?? err.code ?? null;
  }
  if (err && typeof err === 'object') {
    const rec = err as { errorCode?: unknown; code?: unknown; error?: unknown };
    if (typeof rec.errorCode === 'string') return rec.errorCode;
    if (typeof rec.code === 'string') return rec.code;
    if (typeof rec.error === 'string') return rec.error;
  }
  return null;
}

function resolveApprovalErrorKey(err: unknown): {
  errorKey: string;
  code: string | null;
  status: number | null;
} {
  const code = extractApprovalErrorCode(err);
  const status = err instanceof ApiError ? err.status : null;
  // Shared error codes take priority over HTTP status codes (e.g. 403 + HUMAN_AUTH_REQUIRED).
  if (code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.HUMAN_AUTH_REQUIRED) {
    return { errorKey: 'quick_collab_approval.error_human_auth_required', code, status };
  }
  if (code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.EXPIRED) {
    return { errorKey: 'quick_collab_approval.error_expired', code, status };
  }
  if (code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.ALREADY_DECIDED) {
    return { errorKey: 'quick_collab_approval.error_already_decided', code, status };
  }
  if (code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.FORBIDDEN) {
    return { errorKey: 'quick_collab_approval.error_forbidden', code, status };
  }
  if (code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.NOT_FOUND) {
    return { errorKey: 'quick_collab_approval.error_not_found', code, status };
  }
  if (code === QUICK_COLLAB_ERRORS.LIMIT_EXCEEDED) {
    return { errorKey: 'quick_collab_approval.error_limit_exceeded', code, status };
  }
  if (status === 410) {
    return { errorKey: 'quick_collab_approval.error_expired', code, status };
  }
  if (status === 409) {
    return { errorKey: 'quick_collab_approval.error_already_decided', code, status };
  }
  if (status === 403) {
    return { errorKey: 'quick_collab_approval.error_forbidden', code, status };
  }
  if (status === 404) {
    return { errorKey: 'quick_collab_approval.error_not_found', code, status };
  }
  if (status === 401) {
    return { errorKey: 'quick_collab_approval.error_human_auth_required', code, status };
  }
  return { errorKey: 'quick_collab_approval.action_failed', code, status };
}

function getEffectiveStatus(approval: QuickCollabAddApprovalRecord, now: number): QuickCollabAddApprovalStatus {
  if (
    approval.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING
    && typeof approval.expiresAt === 'number'
    && approval.expiresAt > 0
    && approval.expiresAt <= now
  ) {
    return QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED;
  }
  return approval.status;
}

function isClockExpiredPending(approval: QuickCollabAddApprovalRecord, now: number): boolean {
  return (
    approval.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING
    && getEffectiveStatus(approval, now) === QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED
  );
}

export function QuickCollabAddApprovalCard({
  eventId,
  initialApproval,
  serverId,
  relayOrigin,
  accountUserId,
  accountReady = true,
  ws,
}: QuickCollabAddApprovalCardProps) {
  const { t } = useTranslation();
  const effectiveServerId = serverId ?? initialApproval.hostServerId;
  const effectiveRelayOrigin = relayOrigin !== undefined
    ? (relayOrigin ? normalizeRelayOrigin(relayOrigin) : null)
    : (ws?.getExternalRelayOrigin?.() ? normalizeRelayOrigin(ws.getExternalRelayOrigin()) : null);
  const rawAccountUserId = accountUserId !== undefined
    ? accountUserId
    : (ws?.getExplicitAccountUserId?.() ?? ws?.getAccountUserId?.() ?? undefined);
  const effectiveAccountUserId = typeof rawAccountUserId === 'string'
    ? (rawAccountUserId.trim() || null)
    : (rawAccountUserId === null ? null : undefined);
  const scopeKey = `${effectiveRelayOrigin ?? ''}\0${effectiveAccountUserId ?? ''}\0${effectiveServerId ?? ''}\0${initialApproval.id}`;

  const [approval, setApproval] = useState<QuickCollabAddApprovalRecord>(initialApproval);
  const [pendingAction, setPendingAction] = useState<'approve' | 'reject' | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [expiredByClock, setExpiredByClock] = useState<boolean>(() => isClockExpiredPending(initialApproval, Date.now()));
  const inFlightRef = useRef(false);
  const scopeEpochRef = useRef(0);
  const lastScopeKeyRef = useRef(scopeKey);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const resolvedScope = {
    serverId: effectiveServerId,
    relayOrigin: effectiveRelayOrigin,
    ...(effectiveAccountUserId !== undefined ? { accountUserId: effectiveAccountUserId } : {}),
  };

  const storeApproval = useQuickCollabAddApprovalUpdate(
    accountReady ? initialApproval.id : undefined,
    resolvedScope,
  );

  const applySnapshot = (next: QuickCollabAddApprovalRecord, clearError = false) => {
    setApproval((prev) => {
      if (prev.id !== next.id) return next;
      return shouldAcceptQuickCollabAddApprovalSnapshot(prev, next) ? next : prev;
    });
    if (next.status !== QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING) {
      setExpiredByClock(false);
    }
    if (clearError) setErrorKey(null);
  };

  // Reset local state and invalidate in-flight callbacks whenever account/relay/server/approval scope changes.
  useEffect(() => {
    if (lastScopeKeyRef.current === scopeKey) return;
    lastScopeKeyRef.current = scopeKey;
    scopeEpochRef.current += 1;
    inFlightRef.current = false;
    setPendingAction(null);
    setErrorKey(null);
    const cached = accountReady ? getQuickCollabAddApprovalUpdate(initialApproval.id, resolvedScope) : null;
    const base = cached && shouldAcceptQuickCollabAddApprovalSnapshot(initialApproval, cached)
      ? cached
      : initialApproval;
    setApproval(base);
    setExpiredByClock(isClockExpiredPending(base, Date.now()));
  }, [accountReady, initialApproval, scopeKey]);

  useEffect(() => {
    applySnapshot(initialApproval);
  }, [initialApproval]);

  useEffect(() => {
    if (!storeApproval || storeApproval.id !== initialApproval.id) return;
    applySnapshot(storeApproval);
  }, [storeApproval, initialApproval.id]);

  useEffect(() => {
    if (!ws || typeof ws.onMessage !== 'function' || !accountReady) return undefined;
    const epochAtSubscribe = scopeEpochRef.current;
    return ws.onMessage((msg) => {
      if (epochAtSubscribe !== scopeEpochRef.current) return;
      const frame = msg as Partial<QuickCollabAddApprovalUpdatedFrame> | null;
      if (!frame || frame.type !== QUICK_COLLAB_ADD_APPROVAL_WS_MSG || !frame.approval) return;
      if (frame.approval.id !== approval.id) return;
      applySnapshot(frame.approval, true);
      setQuickCollabAddApprovalUpdate(frame.approval, resolvedScope);
    });
  }, [accountReady, approval.id, effectiveAccountUserId, effectiveRelayOrigin, effectiveServerId, ws]);

  // One-shot expiry timer (no polling loop) so an idle pending card flips to expired at expiresAt.
  useEffect(() => {
    if (approval.status !== QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING) {
      setExpiredByClock(false);
      return undefined;
    }
    if (typeof approval.expiresAt !== 'number' || approval.expiresAt <= 0) {
      setExpiredByClock(false);
      return undefined;
    }
    const remaining = approval.expiresAt - Date.now();
    if (remaining <= 0) {
      setExpiredByClock(true);
      return undefined;
    }
    setExpiredByClock(false);
    const timer = window.setTimeout(() => {
      setExpiredByClock(true);
    }, remaining);
    return () => {
      window.clearTimeout(timer);
    };
  }, [approval.id, approval.status, approval.expiresAt]);

  const effectiveStatus: QuickCollabAddApprovalStatus = expiredByClock
    && approval.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING
    ? QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED
    : getEffectiveStatus(approval, Date.now());
  const isPending = effectiveStatus === QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING;
  const isTerminal = !isPending;

  const reconcileFromServer = async (reqEpoch: number, reqScope: typeof resolvedScope) => {
    try {
      const list = await listQuickCollabAddApprovals(
        approval.hostServerId,
        approval.hostSessionKey,
        reqScope,
      );
      if (!isMountedRef.current || reqEpoch !== scopeEpochRef.current) return;
      const latest = list.find((item) => item.id === approval.id);
      if (latest) {
        applySnapshot(latest);
        setQuickCollabAddApprovalUpdate(latest, reqScope);
      }
    } catch {
      // Preserve the primary localized error alert if best-effort reconciliation fails.
    }
  };

  const handleDecision = async (decision: 'approve' | 'reject') => {
    if (!isPending || !accountReady || inFlightRef.current) return;
    if (
      typeof approval.expiresAt === 'number'
      && approval.expiresAt > 0
      && approval.expiresAt <= Date.now()
    ) {
      setExpiredByClock(true);
      setErrorKey('quick_collab_approval.error_expired');
      return;
    }
    const reqEpoch = scopeEpochRef.current;
    const reqScope = { ...resolvedScope };
    inFlightRef.current = true;
    setPendingAction(decision);
    setErrorKey(null);
    try {
      const updated = decision === 'approve'
        ? await approveQuickCollabAddApproval(approval.id, reqScope)
        : await rejectQuickCollabAddApproval(approval.id, reqScope);
      if (!isMountedRef.current || reqEpoch !== scopeEpochRef.current) return;
      applySnapshot(updated, true);
      setQuickCollabAddApprovalUpdate(updated, reqScope);
    } catch (err) {
      if (!isMountedRef.current || reqEpoch !== scopeEpochRef.current) return;
      const mapped = resolveApprovalErrorKey(err);
      if (mapped.code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.EXPIRED || (mapped.code === null && mapped.status === 410)) {
        setExpiredByClock(true);
        const expiredSnap: QuickCollabAddApprovalRecord = {
          ...approval,
          status: QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED,
          updatedAt: Date.now(),
        };
        applySnapshot(expiredSnap);
        setQuickCollabAddApprovalUpdate(expiredSnap, reqScope);
      } else if (
        mapped.code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.ALREADY_DECIDED
        || (mapped.code === null && mapped.status === 409)
      ) {
        void reconcileFromServer(reqEpoch, reqScope);
      }
      setErrorKey(mapped.errorKey);
    } finally {
      if (isMountedRef.current && reqEpoch === scopeEpochRef.current) {
        inFlightRef.current = false;
        setPendingAction(null);
      }
    }
  };

  const statusLabel = effectiveStatus === QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED
    ? t('quick_collab_approval.status_approved')
    : effectiveStatus === QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED
      ? t('quick_collab_approval.status_rejected')
      : effectiveStatus === QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED
        ? t('quick_collab_approval.status_expired')
        : t('quick_collab_approval.status_pending');

  const kindLabel = approval.targetKind === QUICK_COLLAB_TARGET_KINDS.SUB
    ? t('quick_collab_approval.kind_sub')
    : t('quick_collab_approval.kind_main');
  const projectDisplay = approval.targetProjectName
    ? decodeSanitizedProjectSlug(approval.targetProjectName)
    : '';
  const targetDisplay = formatReadableSessionDisplayName({
    sessionName: approval.targetSessionKey,
    label: approval.targetLabel,
    projectName: projectDisplay,
    serverId: approval.targetServerId,
    subFallbackLabel: kindLabel,
  });
  const rawServerName = approval.targetServerName?.trim() ?? '';
  const serverDisplay = rawServerName && rawServerName !== approval.targetServerId
    ? rawServerName
    : '';

  const terminalSummary = effectiveStatus === QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED
    ? t('quick_collab_approval.terminal_approved')
    : effectiveStatus === QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED
      ? t('quick_collab_approval.terminal_rejected')
      : effectiveStatus === QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED
        ? t('quick_collab_approval.terminal_expired')
        : null;

  return (
    <section
      class={`chat-event chat-assistant chat-quick-collab-card chat-quick-collab-approval-card is-${effectiveStatus}`}
      data-event-id={eventId}
      data-approval-id={approval.id}
      data-status={effectiveStatus}
      data-testid="quick-collab-add-approval-card"
      aria-label={t('quick_collab_approval.card_aria', { target: targetDisplay })}
    >
      <header class="chat-quick-collab-card-header chat-quick-collab-approval-header" data-copy-ignore="true">
        <span class={`chat-quick-collab-card-badge is-approval is-${effectiveStatus}`}>
          {t('quick_collab_approval.badge')}
        </span>
        <span class={`chat-quick-collab-approval-status is-${effectiveStatus}`}>
          {statusLabel}
        </span>
      </header>

      <div class="chat-quick-collab-approval-title">
        {t('quick_collab_approval.title')}
      </div>

      <dl class="chat-quick-collab-approval-details">
        {serverDisplay && (
          <div class="chat-quick-collab-approval-row">
            <dt class="chat-quick-collab-approval-label">{t('quick_collab_approval.field_server')}</dt>
            <dd class="chat-quick-collab-approval-value">
              <span class="chat-quick-collab-approval-primary">{serverDisplay}</span>
            </dd>
          </div>
        )}

        {projectDisplay && (
          <div class="chat-quick-collab-approval-row">
            <dt class="chat-quick-collab-approval-label">{t('quick_collab_approval.field_project')}</dt>
            <dd class="chat-quick-collab-approval-value">
              <span class="chat-quick-collab-approval-primary">{projectDisplay}</span>
            </dd>
          </div>
        )}

        <div class="chat-quick-collab-approval-row">
          <dt class="chat-quick-collab-approval-label">{t('quick_collab_approval.field_session')}</dt>
          <dd class="chat-quick-collab-approval-value">
            <span class="chat-quick-collab-approval-primary">{targetDisplay}</span>
            <span class={`chat-quick-collab-approval-kind is-${approval.targetKind}`}>{kindLabel}</span>
          </dd>
        </div>

        {approval.customAlias && (
          <div class="chat-quick-collab-approval-row">
            <dt class="chat-quick-collab-approval-label">{t('quick_collab_approval.field_alias')}</dt>
            <dd class="chat-quick-collab-approval-value">
              <span class="chat-quick-collab-approval-code">{approval.customAlias}</span>
            </dd>
          </div>
        )}

        {approval.reason && (
          <div class="chat-quick-collab-approval-row is-reason">
            <dt class="chat-quick-collab-approval-label">{t('quick_collab_approval.field_reason')}</dt>
            <dd class="chat-quick-collab-approval-value chat-quick-collab-approval-reason">
              {approval.reason}
            </dd>
          </div>
        )}
      </dl>

      {isPending && (
        <div class="chat-quick-collab-approval-actions" data-copy-ignore="true">
          <button
            type="button"
            class="chat-quick-collab-approval-btn is-approve"
            disabled={pendingAction !== null || !accountReady}
            onClick={() => { void handleDecision('approve'); }}
          >
            {pendingAction === 'approve'
              ? t('quick_collab_approval.approving')
              : t('quick_collab_approval.approve_button')}
          </button>
          <button
            type="button"
            class="chat-quick-collab-approval-btn is-reject"
            disabled={pendingAction !== null || !accountReady}
            onClick={() => { void handleDecision('reject'); }}
          >
            {pendingAction === 'reject'
              ? t('quick_collab_approval.rejecting')
              : t('quick_collab_approval.reject_button')}
          </button>
        </div>
      )}

      {isTerminal && terminalSummary && (
        <div class={`chat-quick-collab-approval-terminal is-${effectiveStatus}`}>
          {terminalSummary}
        </div>
      )}

      {errorKey && (
        <div class="chat-quick-collab-approval-error" role="alert">
          {t(errorKey)}
        </div>
      )}
    </section>
  );
}
