import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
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
import {
  setQuickCollabAddApprovalUpdate,
  useQuickCollabAddApprovalUpdate,
} from '../stores/quick-collab-add-approval-store.js';

export interface QuickCollabAddApprovalCardProps {
  eventId: string;
  initialApproval: QuickCollabAddApprovalRecord;
  serverId?: string | null;
  relayOrigin?: string | null;
  ws?: { onMessage?: (handler: (msg: unknown) => void) => () => void } | null;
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

export function QuickCollabAddApprovalCard({
  eventId,
  initialApproval,
  serverId,
  relayOrigin,
  ws,
}: QuickCollabAddApprovalCardProps) {
  const { t } = useTranslation();
  const [approval, setApproval] = useState<QuickCollabAddApprovalRecord>(initialApproval);
  const [pendingAction, setPendingAction] = useState<'approve' | 'reject' | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [expiredByClock, setExpiredByClock] = useState<boolean>(() => (
    getEffectiveStatus(initialApproval, Date.now()) === QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED
    && initialApproval.status === QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING
  ));
  const inFlightRef = useRef(false);
  const tRef = useRef(t);
  tRef.current = t;

  const effectiveServerId = serverId ?? initialApproval.hostServerId;
  const storeApproval = useQuickCollabAddApprovalUpdate(initialApproval.id, {
    serverId: effectiveServerId,
    relayOrigin: relayOrigin ?? null,
  });

  const applySnapshot = (next: QuickCollabAddApprovalRecord, clearError = false) => {
    setApproval((prev) => {
      if (prev.id !== next.id) return next;
      return shouldAcceptQuickCollabAddApprovalSnapshot(prev, next) ? next : prev;
    });
    if (next.status !== QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING) {
      setExpiredByClock(false);
    }
    if (clearError) setErrorText(null);
  };

  useEffect(() => {
    applySnapshot(initialApproval);
  }, [initialApproval]);

  useEffect(() => {
    if (!storeApproval || storeApproval.id !== initialApproval.id) return;
    applySnapshot(storeApproval, true);
  }, [storeApproval, initialApproval.id]);

  useEffect(() => {
    if (!ws || typeof ws.onMessage !== 'function') return undefined;
    return ws.onMessage((msg) => {
      const frame = msg as Partial<QuickCollabAddApprovalUpdatedFrame> | null;
      if (!frame || frame.type !== QUICK_COLLAB_ADD_APPROVAL_WS_MSG || !frame.approval) return;
      if (frame.approval.id !== approval.id) return;
      applySnapshot(frame.approval, true);
      setQuickCollabAddApprovalUpdate(frame.approval, {
        serverId: effectiveServerId,
        relayOrigin: relayOrigin ?? null,
      });
    });
  }, [approval.id, effectiveServerId, relayOrigin, ws]);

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

  const reconcileFromServer = async () => {
    try {
      const list = await listQuickCollabAddApprovals(
        approval.hostServerId,
        approval.hostSessionKey,
        { serverId: effectiveServerId, relayOrigin: relayOrigin ?? null },
      );
      const latest = list.find((item) => item.id === approval.id);
      if (latest) {
        applySnapshot(latest);
        setQuickCollabAddApprovalUpdate(latest, {
          serverId: effectiveServerId,
          relayOrigin: relayOrigin ?? null,
        });
      }
    } catch {
      // Preserve the primary error alert if best-effort reconciliation fails.
    }
  };

  const handleDecision = async (decision: 'approve' | 'reject') => {
    if (!isPending || inFlightRef.current) return;
    if (
      typeof approval.expiresAt === 'number'
      && approval.expiresAt > 0
      && approval.expiresAt <= Date.now()
    ) {
      setExpiredByClock(true);
      setErrorText(tRef.current('quick_collab_approval.error_expired'));
      return;
    }
    inFlightRef.current = true;
    setPendingAction(decision);
    setErrorText(null);
    try {
      const reqOpts = {
        serverId: effectiveServerId,
        relayOrigin: relayOrigin ?? null,
      };
      const updated = decision === 'approve'
        ? await approveQuickCollabAddApproval(approval.id, reqOpts)
        : await rejectQuickCollabAddApproval(approval.id, reqOpts);
      applySnapshot(updated, true);
      setQuickCollabAddApprovalUpdate(updated, reqOpts);
    } catch (err) {
      const code = extractApprovalErrorCode(err);
      const status = err instanceof ApiError ? err.status : null;
      if (code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.EXPIRED || status === 410) {
        setExpiredByClock(true);
        const expiredSnap: QuickCollabAddApprovalRecord = {
          ...approval,
          status: QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED,
          updatedAt: Date.now(),
        };
        applySnapshot(expiredSnap);
        setQuickCollabAddApprovalUpdate(expiredSnap, {
          serverId: effectiveServerId,
          relayOrigin: relayOrigin ?? null,
        });
        setErrorText(tRef.current('quick_collab_approval.error_expired'));
      } else if (code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.ALREADY_DECIDED || status === 409) {
        setErrorText(tRef.current('quick_collab_approval.error_already_decided'));
        void reconcileFromServer();
      } else if (code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.FORBIDDEN || status === 403) {
        setErrorText(tRef.current('quick_collab_approval.error_forbidden'));
      } else if (code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.NOT_FOUND || status === 404) {
        setErrorText(tRef.current('quick_collab_approval.error_not_found'));
      } else if (code === QUICK_COLLAB_ADD_APPROVAL_ERRORS.HUMAN_AUTH_REQUIRED || status === 401) {
        setErrorText(tRef.current('quick_collab_approval.error_human_auth_required'));
      } else {
        setErrorText(
          err instanceof Error && err.message
            ? err.message
            : tRef.current('quick_collab_approval.action_failed'),
        );
      }
    } finally {
      inFlightRef.current = false;
      setPendingAction(null);
    }
  };

  const statusLabel = effectiveStatus === QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED
    ? t('quick_collab_approval.status_approved')
    : effectiveStatus === QUICK_COLLAB_ADD_APPROVAL_STATUS.REJECTED
      ? t('quick_collab_approval.status_rejected')
      : effectiveStatus === QUICK_COLLAB_ADD_APPROVAL_STATUS.EXPIRED
        ? t('quick_collab_approval.status_expired')
        : t('quick_collab_approval.status_pending');

  const targetDisplay = approval.targetLabel || approval.targetSessionKey;
  const serverDisplay = approval.targetServerName || approval.targetServerId;
  const kindLabel = approval.targetKind === 'sub'
    ? t('quick_collab_approval.kind_sub')
    : t('quick_collab_approval.kind_main');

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
        <div class="chat-quick-collab-approval-row">
          <dt class="chat-quick-collab-approval-label">{t('quick_collab_approval.field_server')}</dt>
          <dd class="chat-quick-collab-approval-value">
            <span class="chat-quick-collab-approval-primary">{serverDisplay}</span>
            {approval.targetServerName && approval.targetServerName !== approval.targetServerId && (
              <span class="chat-quick-collab-approval-code">{approval.targetServerId}</span>
            )}
          </dd>
        </div>

        {approval.targetProjectName && (
          <div class="chat-quick-collab-approval-row">
            <dt class="chat-quick-collab-approval-label">{t('quick_collab_approval.field_project')}</dt>
            <dd class="chat-quick-collab-approval-value">
              <span class="chat-quick-collab-approval-primary">{approval.targetProjectName}</span>
            </dd>
          </div>
        )}

        <div class="chat-quick-collab-approval-row">
          <dt class="chat-quick-collab-approval-label">{t('quick_collab_approval.field_session')}</dt>
          <dd class="chat-quick-collab-approval-value">
            <span class="chat-quick-collab-approval-primary">{targetDisplay}</span>
            <span class={`chat-quick-collab-approval-kind is-${approval.targetKind}`}>{kindLabel}</span>
            {approval.targetLabel && approval.targetLabel !== approval.targetSessionKey && (
              <span class="chat-quick-collab-approval-code">{approval.targetSessionKey}</span>
            )}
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
            disabled={pendingAction !== null}
            onClick={() => { void handleDecision('approve'); }}
          >
            {pendingAction === 'approve'
              ? t('quick_collab_approval.approving')
              : t('quick_collab_approval.approve_button')}
          </button>
          <button
            type="button"
            class="chat-quick-collab-approval-btn is-reject"
            disabled={pendingAction !== null}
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

      {errorText && (
        <div class="chat-quick-collab-approval-error" role="alert">
          {errorText}
        </div>
      )}
    </section>
  );
}
