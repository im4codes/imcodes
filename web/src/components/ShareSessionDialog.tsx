import type { JSX } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ApiError,
  createShare,
  getMyServerPrivateDevicePolicy,
  listSharesForTarget,
  revokeShare,
  updateMyServerPrivateDevicePolicy,
  updateShare,
} from '../api.js';
import {
  buildCurrentTabShareTarget,
  effectiveShareGrantStatus,
  isParticipantRole,
  isShareGrantActive,
  shareTargetKey,
  type ShareDialogTarget,
  type ShareGrantSummary,
  type ShareRole,
  type ShareTarget,
} from '../tab-sharing-ui.js';
import { ConfirmButton } from './ConfirmButton.js';
import { RemoteDesktopOwnerAccess } from './RemoteDesktopOwnerAccess.js';

interface RemoteDesktopShareAccess {
  hostId: string | null;
  endpointLabel: string;
}

interface Props {
  target: ShareDialogTarget;
  onClose: () => void;
  onSharesChanged?: () => void;
  /** Fixed machine targets reuse grant management without exposing Tab/server scope choices. */
  fixedTarget?: ShareTarget;
  variant?: 'session' | 'machine';
  /** Owner-only public remote-desktop access lives inside the machine share dialog. */
  remoteDesktopAccess?: RemoteDesktopShareAccess;
  initialMachineSection?: 'account' | 'remote-desktop';
  /** Existing shares for the source server, used to preselect active scope and show cross-scope counts. */
  existingServerShares?: readonly ShareGrantSummary[];
  /** Whether `existingServerShares` has finished loading for `target.serverId`. */
  existingServerSharesLoaded?: boolean;
}

type TargetChoice = 'current-tab' | 'server';
type MachineShareSection = 'account' | 'remote-desktop';

function formatShareError(error: unknown): string {
  if (error instanceof ApiError) return error.body || error.message;
  if (error instanceof Error) return error.message;
  return String(error || 'share_failed');
}

function getGrantDisplayName(grant: ShareGrantSummary): string {
  return grant.targetUserDisplayName?.trim() || grant.targetUserId;
}

function countActiveShares(shares: readonly ShareGrantSummary[], nowMs = Date.now()): number {
  let count = 0;
  for (const share of shares) {
    if (isShareGrantActive(share, nowMs)) count += 1;
  }
  return count;
}

function countActiveSharesForTarget(
  shares: readonly ShareGrantSummary[] | undefined,
  targetKey: string | null,
  nowMs = Date.now(),
): number {
  if (!shares || !targetKey) return 0;
  let count = 0;
  for (const share of shares) {
    if (isShareGrantActive(share, nowMs) && shareTargetKey(share.target) === targetKey) {
      count += 1;
    }
  }
  return count;
}

function resolveInitialTargetChoice(
  fixedTarget: ShareTarget | undefined,
  existingServerShares: readonly ShareGrantSummary[] | undefined,
  currentTabKey: string | null,
  serverKey: string | null,
): TargetChoice {
  if (fixedTarget || !existingServerShares) return 'current-tab';
  if (countActiveSharesForTarget(existingServerShares, currentTabKey) > 0) return 'current-tab';
  return countActiveSharesForTarget(existingServerShares, serverKey) > 0 ? 'server' : 'current-tab';
}

export function ShareSessionDialog({
  target,
  onClose,
  onSharesChanged,
  fixedTarget,
  variant = 'session',
  remoteDesktopAccess,
  initialMachineSection = 'account',
  existingServerShares,
  existingServerSharesLoaded,
}: Props) {
  const { t } = useTranslation();
  const fixedTargetKey = shareTargetKey(fixedTarget);
  // ControlledNodesPanel refreshes presence in the background and recreates
  // its inline target objects on every render. Preserve the first object per
  // target identity so equivalence-preserving rerenders never retrigger `loadShares`.
  const fixedTargetRef = useRef<{ key: string | null; target: ShareTarget | undefined }>({
    key: fixedTargetKey,
    target: fixedTarget,
  });
  if (fixedTargetRef.current.key !== fixedTargetKey) {
    fixedTargetRef.current = { key: fixedTargetKey, target: fixedTarget };
  }
  const stableFixedTarget = fixedTargetRef.current.target;
  const currentTabTarget = useMemo<ShareTarget>(() => buildCurrentTabShareTarget(target), [
    target.serverId,
    target.sessionName,
    target.subSessionDisplayName,
    target.subSessionId,
  ]);
  const currentTabKey = shareTargetKey(currentTabTarget);
  const serverTarget = useMemo<ShareTarget>(() => ({ kind: 'server', serverId: target.serverId }), [target.serverId]);
  const serverKey = shareTargetKey(serverTarget);
  const dialogScopeIdentity = `${fixedTargetKey ?? ''}|${currentTabKey ?? ''}|${serverKey ?? ''}`;
  const hasExistingServerSharesProp = existingServerShares !== undefined;
  const isManifestReady = existingServerSharesLoaded === true
    || (existingServerSharesLoaded === undefined && hasExistingServerSharesProp && existingServerShares.length > 0);

  const [targetChoice, setTargetChoice] = useState<TargetChoice>(() => (
    resolveInitialTargetChoice(stableFixedTarget, existingServerShares, currentTabKey, serverKey)
  ));
  const [machineSection, setMachineSection] = useState<MachineShareSection>(initialMachineSection);
  const [role, setRole] = useState<ShareRole>('viewer');
  const [targetUser, setTargetUser] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sharesByTarget, setSharesByTarget] = useState<Record<string, ShareGrantSummary[]>>({});
  const [sharesLoading, setSharesLoading] = useState(false);
  const [updatingShareId, setUpdatingShareId] = useState<string | null>(null);
  const [blockPrivateDevices, setBlockPrivateDevices] = useState(false);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policySaving, setPolicySaving] = useState(false);
  const accountTabRef = useRef<HTMLButtonElement>(null);
  const remoteDesktopTabRef = useRef<HTMLButtonElement>(null);
  const loadGenerationRef = useRef(0);
  const scopeEpochRef = useRef(0);
  const submitGenerationRef = useRef(0);
  const updatingGenRef = useRef(0);
  const policyEpochRef = useRef(0);
  const policySaveGenRef = useRef(0);
  const hasManualTargetChoiceRef = useRef(false);
  const defaultTargetResolvedRef = useRef(isManifestReady);
  const mutationEpochByKeyRef = useRef<Record<string, number>>({});
  const loadedTargetsRef = useRef<Record<string, boolean>>({});
  const prevDialogScopeRef = useRef(dialogScopeIdentity);
  const targetUserRef = useRef(targetUser);
  targetUserRef.current = targetUser;
  const existingServerSharesRef = useRef(existingServerShares);
  existingServerSharesRef.current = existingServerShares;
  const hasRemoteDesktopSection = variant === 'machine' && remoteDesktopAccess !== undefined;

  const selectedTarget = useMemo<ShareTarget>(() => (
    stableFixedTarget ?? (targetChoice === 'server' ? serverTarget : currentTabTarget)
  ), [stableFixedTarget, targetChoice, serverTarget, currentTabTarget]);
  const selectedTargetKey = shareTargetKey(selectedTarget);
  const selectedTargetKeyRef = useRef(selectedTargetKey);
  selectedTargetKeyRef.current = selectedTargetKey;

  const shares = useMemo<ShareGrantSummary[]>(
    () => (selectedTargetKey ? (sharesByTarget[selectedTargetKey] ?? []) : []),
    [selectedTargetKey, sharesByTarget],
  );

  const selectTargetChoice = useCallback((next: TargetChoice) => {
    hasManualTargetChoiceRef.current = true;
    setTargetChoice(next);
  }, []);

  useEffect(() => {
    const scopeChanged = prevDialogScopeRef.current !== dialogScopeIdentity;
    if (scopeChanged) {
      prevDialogScopeRef.current = dialogScopeIdentity;
      loadGenerationRef.current += 1;
      scopeEpochRef.current += 1;
      submitGenerationRef.current += 1;
      updatingGenRef.current += 1;
      hasManualTargetChoiceRef.current = false;
      defaultTargetResolvedRef.current = isManifestReady;
      setSubmitting(false);
      setUpdatingShareId(null);
      setError(null);
      setTargetChoice(
        resolveInitialTargetChoice(stableFixedTarget, existingServerShares, currentTabKey, serverKey),
      );
      return;
    }
    if (
      !stableFixedTarget
      && isManifestReady
      && !defaultTargetResolvedRef.current
      && !hasManualTargetChoiceRef.current
    ) {
      defaultTargetResolvedRef.current = true;
      setTargetChoice(
        resolveInitialTargetChoice(stableFixedTarget, existingServerShares, currentTabKey, serverKey),
      );
    }
  }, [
    currentTabKey,
    dialogScopeIdentity,
    existingServerShares,
    isManifestReady,
    serverKey,
    stableFixedTarget,
  ]);

  const applyMutatedShare = useCallback((
    nextShare: ShareGrantSummary,
    fallbackTargetKey: string | null,
    mode: 'prepend' | 'replace',
  ) => {
    const effectiveKey = shareTargetKey(nextShare.target) ?? fallbackTargetKey;
    if (!effectiveKey) return;
    mutationEpochByKeyRef.current[effectiveKey] = (mutationEpochByKeyRef.current[effectiveKey] ?? 0) + 1;
    setSharesByTarget((prev) => {
      const baseList = prev[effectiveKey] ?? (
        (existingServerSharesRef.current ?? []).filter((item) => shareTargetKey(item.target) === effectiveKey)
      );
      let nextList: ShareGrantSummary[];
      if (mode === 'prepend') {
        nextList = [nextShare, ...baseList.filter((item) => item.id !== nextShare.id)];
      } else {
        const exists = baseList.some((item) => item.id === nextShare.id);
        nextList = exists
          ? baseList.map((item) => (item.id === nextShare.id ? nextShare : item))
          : [nextShare, ...baseList];
      }
      return {
        ...prev,
        [effectiveKey]: nextList,
      };
    });
  }, []);

  const currentTabActiveCount = currentTabKey
    ? (sharesByTarget[currentTabKey] !== undefined
      ? countActiveShares(sharesByTarget[currentTabKey])
      : countActiveSharesForTarget(existingServerShares, currentTabKey))
    : 0;
  const serverActiveCount = serverKey
    ? (sharesByTarget[serverKey] !== undefined
      ? countActiveShares(sharesByTarget[serverKey])
      : countActiveSharesForTarget(existingServerShares, serverKey))
    : 0;

  const targetLabel = fixedTarget
    ? target.tabLabel
    : targetChoice === 'server'
    ? (target.serverLabel?.trim() || t('share.target.serverFallback'))
    : target.tabLabel;
  const isDeviceShare = variant === 'machine' || targetChoice === 'server' || fixedTarget?.kind === 'server';
  const roleHelpKey = variant === 'machine'
    ? `controlled_nodes.share.role_help.${role}`
    : (selectedTarget.kind === 'server' && role === 'participant'
      ? 'share.roleHelp.serverParticipant'
      : `share.roleHelp.${role}`);

  const loadShares = useCallback(async () => {
    const generation = ++loadGenerationRef.current;
    const requestServerId = target.serverId;
    const requestTarget = selectedTarget;
    const requestKey = selectedTargetKey;
    const startMutationEpoch = requestKey ? (mutationEpochByKeyRef.current[requestKey] ?? 0) : 0;
    setSharesLoading(true);
    setError(null);
    try {
      const fetched = await listSharesForTarget(requestServerId, requestTarget);
      if (generation !== loadGenerationRef.current) return;
      if (requestKey) {
        const currentMutationEpoch = mutationEpochByKeyRef.current[requestKey] ?? 0;
        const alreadyLoaded = loadedTargetsRef.current[requestKey] === true;
        loadedTargetsRef.current[requestKey] = true;
        if (currentMutationEpoch === startMutationEpoch) {
          setSharesByTarget((prev) => ({
            ...prev,
            [requestKey]: fetched,
          }));
        } else if (!alreadyLoaded) {
          // A mutation finished before the first GET resolved; keep mutated entries and add unseen server rows.
          setSharesByTarget((prev) => {
            const existing = prev[requestKey] ?? [];
            const existingIds = new Set(existing.map((item) => item.id));
            return {
              ...prev,
              [requestKey]: [...existing, ...fetched.filter((item) => !existingIds.has(item.id))],
            };
          });
        }
      }
    } catch (err) {
      if (generation !== loadGenerationRef.current) return;
      // Preserve any previously loaded/mutated target cache or unloaded fallback
      // to `existingServerShares` on fetch errors so failure never appears as 0 grants.
      setError(formatShareError(err));
    } finally {
      if (generation === loadGenerationRef.current) {
        setSharesLoading(false);
      }
    }
  }, [selectedTarget, selectedTargetKey, target.serverId]);

  useEffect(() => {
    void loadShares();
  }, [loadShares]);

  useEffect(() => {
    policyEpochRef.current += 1;
    policySaveGenRef.current += 1;
    setPolicySaving(false);
    setBlockPrivateDevices(false);
    if (variant === 'machine' || typeof getMyServerPrivateDevicePolicy !== 'function') {
      setPolicyLoading(false);
      return;
    }
    const req = getMyServerPrivateDevicePolicy(target.serverId);
    if (!req || typeof req.then !== 'function') {
      setPolicyLoading(false);
      return;
    }
    let cancelled = false;
    setPolicyLoading(true);
    void req
      .then((res) => {
        if (!cancelled && res && typeof res === 'object') {
          setBlockPrivateDevices(res.blockPrivateDevices === true);
        }
      })
      .catch(() => {
        // Policy read failure stays silent so grant management keeps working.
      })
      .finally(() => {
        if (!cancelled) setPolicyLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [target.serverId, variant]);

  const handleTogglePrivateDevices = useCallback(async () => {
    if (policySaving || policyLoading || typeof updateMyServerPrivateDevicePolicy !== 'function') return;
    const requestServerId = target.serverId;
    const requestPolicyEpoch = policyEpochRef.current;
    const saveGen = ++policySaveGenRef.current;
    const next = !blockPrivateDevices;
    setPolicySaving(true);
    setError(null);
    setBlockPrivateDevices(next);
    try {
      const res = await updateMyServerPrivateDevicePolicy(requestServerId, next);
      if (requestPolicyEpoch !== policyEpochRef.current) return;
      setBlockPrivateDevices(res.blockPrivateDevices === true);
    } catch (err) {
      if (requestPolicyEpoch !== policyEpochRef.current) return;
      setBlockPrivateDevices(!next);
      setError(formatShareError(err));
    } finally {
      if (requestPolicyEpoch === policyEpochRef.current && saveGen === policySaveGenRef.current) {
        setPolicySaving(false);
      }
    }
  }, [blockPrivateDevices, policyLoading, policySaving, target.serverId]);

  const submit = useCallback(async () => {
    const trimmedUser = targetUser.trim();
    if (!trimmedUser || submitting) return;
    hasManualTargetChoiceRef.current = true;
    const requestServerId = target.serverId;
    const requestTarget = selectedTarget;
    const requestTargetKey = selectedTargetKey;
    const requestScopeEpoch = scopeEpochRef.current;
    const submitGen = ++submitGenerationRef.current;
    setSubmitting(true);
    setError(null);
    try {
      const share = await createShare(requestServerId, {
        target: requestTarget,
        targetUserId: trimmedUser,
        role,
      });
      applyMutatedShare(share, requestTargetKey, 'prepend');
      if (requestScopeEpoch === scopeEpochRef.current && targetUserRef.current.trim() === trimmedUser) {
        setTargetUser('');
      }
      onSharesChanged?.();
    } catch (err) {
      if (requestScopeEpoch === scopeEpochRef.current && selectedTargetKeyRef.current === requestTargetKey) {
        setError(formatShareError(err));
      }
    } finally {
      if (submitGen === submitGenerationRef.current) {
        setSubmitting(false);
      }
    }
  }, [applyMutatedShare, onSharesChanged, role, selectedTarget, selectedTargetKey, submitting, target.serverId, targetUser]);

  const handleRoleChange = useCallback(async (share: ShareGrantSummary, nextRole: ShareRole) => {
    if (share.role === nextRole || updatingShareId) return;
    const requestServerId = share.target?.serverId ?? target.serverId;
    const requestTargetKey = shareTargetKey(share.target) ?? selectedTargetKey;
    const requestScopeEpoch = scopeEpochRef.current;
    const updateGen = ++updatingGenRef.current;
    setUpdatingShareId(share.id);
    setError(null);
    try {
      const updated = await updateShare(requestServerId, share.id, { role: nextRole });
      applyMutatedShare(updated, requestTargetKey, 'replace');
      onSharesChanged?.();
    } catch (err) {
      if (requestScopeEpoch === scopeEpochRef.current && selectedTargetKeyRef.current === requestTargetKey) {
        setError(formatShareError(err));
      }
    } finally {
      if (updateGen === updatingGenRef.current) {
        setUpdatingShareId(null);
      }
    }
  }, [applyMutatedShare, onSharesChanged, selectedTargetKey, target.serverId, updatingShareId]);

  const handleRevoke = useCallback(async (share: ShareGrantSummary) => {
    if (updatingShareId) return;
    const requestServerId = share.target?.serverId ?? target.serverId;
    const requestTargetKey = shareTargetKey(share.target) ?? selectedTargetKey;
    const requestScopeEpoch = scopeEpochRef.current;
    const updateGen = ++updatingGenRef.current;
    setUpdatingShareId(share.id);
    setError(null);
    try {
      const revoked = await revokeShare(requestServerId, share.id);
      applyMutatedShare(revoked, requestTargetKey, 'replace');
      onSharesChanged?.();
    } catch (err) {
      if (requestScopeEpoch === scopeEpochRef.current && selectedTargetKeyRef.current === requestTargetKey) {
        setError(formatShareError(err));
      }
    } finally {
      if (updateGen === updatingGenRef.current) {
        setUpdatingShareId(null);
      }
    }
  }, [applyMutatedShare, onSharesChanged, selectedTargetKey, target.serverId, updatingShareId]);

  const handleMachineTabKeyDown = useCallback((event: JSX.TargetedKeyboardEvent<HTMLButtonElement>) => {
    let next: MachineShareSection | null = null;
    if (event.key === 'ArrowLeft' || event.key === 'Home') next = 'account';
    if (event.key === 'ArrowRight' || event.key === 'End') next = 'remote-desktop';
    if (!next) return;
    event.preventDefault();
    setMachineSection(next);
    (next === 'account' ? accountTabRef : remoteDesktopTabRef).current?.focus();
  }, []);

  return (
    <div class="ask-dialog-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="ask-dialog share-dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={t(variant === 'machine' ? 'controlled_nodes.share.title' : 'share.dialogTitle')}>
        <div class="share-dialog-header">
          <div class="share-dialog-title">{t(variant === 'machine' ? 'controlled_nodes.share.title' : 'share.dialogTitle')}</div>
          <div class="share-dialog-subtitle">{t(variant === 'machine' ? 'controlled_nodes.share.subtitle' : 'share.dialogSubtitle', { target: targetLabel })}</div>
        </div>

        <div
          class={`share-security-warning${isParticipantRole(role) ? ' is-participant' : ''}`}
          role="note"
          data-testid="share-security-warning"
        >
          <span class="share-security-warning-icon" aria-hidden="true">⚠</span>
          <span>{t(isDeviceShare ? 'share.warning.device' : 'share.warning.session')}</span>
        </div>

        {hasRemoteDesktopSection && (
          <div class="share-dialog-tabs" role="tablist" aria-label={t('controlled_nodes.share.sections_label')}>
            <button
              ref={accountTabRef}
              id="machine-account-share-tab"
              class={`share-dialog-tab${machineSection === 'account' ? ' is-active' : ''}`}
              type="button"
              role="tab"
              aria-selected={machineSection === 'account'}
              aria-controls="machine-account-share-panel"
              tabIndex={machineSection === 'account' ? 0 : -1}
              onClick={() => setMachineSection('account')}
              onKeyDown={handleMachineTabKeyDown}
            >
              {t('controlled_nodes.share.account_tab')}
            </button>
            <button
              ref={remoteDesktopTabRef}
              id="machine-remote-desktop-share-tab"
              class={`share-dialog-tab${machineSection === 'remote-desktop' ? ' is-active' : ''}`}
              type="button"
              role="tab"
              aria-selected={machineSection === 'remote-desktop'}
              aria-controls="machine-remote-desktop-share-panel"
              tabIndex={machineSection === 'remote-desktop' ? 0 : -1}
              onClick={() => setMachineSection('remote-desktop')}
              onKeyDown={handleMachineTabKeyDown}
            >
              {t('controlled_nodes.share.remote_desktop_tab')}
            </button>
          </div>
        )}

        {(!hasRemoteDesktopSection || machineSection === 'account') && (
          <div
            id={hasRemoteDesktopSection ? 'machine-account-share-panel' : undefined}
            class="share-dialog-panel"
            role={hasRemoteDesktopSection ? 'tabpanel' : undefined}
            aria-labelledby={hasRemoteDesktopSection ? 'machine-account-share-tab' : undefined}
          >
            {!fixedTarget && <div class="share-field">
              <div class="share-field-label">{t('share.target.label')}</div>
              <div class="share-choice-row" role="radiogroup" aria-label={t('share.target.label')}>
                <label class="share-choice">
                  <input
                    type="radio"
                    checked={targetChoice === 'current-tab'}
                    onClick={() => selectTargetChoice('current-tab')}
                    onChange={() => selectTargetChoice('current-tab')}
                  />
                  <span>{t('share.target.currentTab')}</span>
                  {currentTabActiveCount > 0 && (
                    <span class="share-choice-count" data-testid="share-target-count-current-tab">({currentTabActiveCount})</span>
                  )}
                </label>
                <label class="share-choice">
                  <input
                    type="radio"
                    checked={targetChoice === 'server'}
                    onClick={() => selectTargetChoice('server')}
                    onChange={() => selectTargetChoice('server')}
                  />
                  <span>{t('share.target.server')}</span>
                  {serverActiveCount > 0 && (
                    <span class="share-choice-count" data-testid="share-target-count-server">({serverActiveCount})</span>
                  )}
                </label>
              </div>
            </div>}

            <div class="share-field">
              <div class="share-field-label">{t('share.role.label')}</div>
              <div class="share-choice-row" role="radiogroup" aria-label={t('share.role.label')}>
                <label class="share-choice">
                  <input type="radio" checked={role === 'viewer'} onChange={() => setRole('viewer')} />
                  <span>{t('share.role.viewer')}</span>
                </label>
                <label class="share-choice">
                  <input type="radio" checked={role === 'participant'} onChange={() => setRole('participant')} />
                  <span>{t('share.role.participant')}</span>
                </label>
              </div>
              <div class="share-help">{t(roleHelpKey)}</div>
            </div>

            {isParticipantRole(role) && (
              <div class="share-trust-disclosure" role="note">
                <strong>{t(variant === 'machine' ? 'controlled_nodes.share.trust_title' : 'share.trust.title')}</strong>
                <span>{t(variant === 'machine' ? 'controlled_nodes.share.trust_body' : 'share.trust.body')}</span>
              </div>
            )}

            <div class="share-field">
              <label class="share-field-label" for="share-target-user">{t('share.recipient.label')}</label>
              <input
                id="share-target-user"
                class="share-input"
                value={targetUser}
                onInput={(e) => setTargetUser((e.target as HTMLInputElement).value)}
                placeholder={t('share.recipient.placeholder')}
              />
            </div>

            {error && <div class="share-error" role="alert">{error}</div>}

            <div class="share-list" aria-label={t('share.list.label')}>
              <div class="share-list-title">{t('share.list.title')}</div>
              {!fixedTarget && variant !== 'machine' && targetChoice === 'current-tab' && serverActiveCount > 0 && (
                <button
                  type="button"
                  class="share-scope-hint"
                  data-testid="share-covered-by-server-hint"
                  onClick={() => selectTargetChoice('server')}
                >
                  {t('share.list.coveredByServer', { count: serverActiveCount })}
                </button>
              )}
              {sharesLoading && shares.length === 0 ? (
                <div class="share-list-empty">{t('common.loading')}</div>
              ) : shares.length === 0 ? (
                <div class="share-list-empty">{t('share.list.empty')}</div>
              ) : (
                shares.map((share) => {
                  const displayName = getGrantDisplayName(share);
                  const grantStatus = effectiveShareGrantStatus(share);
                  const scopeKind = share.target?.kind ?? selectedTarget.kind;
                  const scopeLabel = share.targetLabel?.trim()
                    || (variant !== 'machine'
                      ? t(scopeKind === 'server' ? 'share.target.server' : 'share.target.currentTab')
                      : '');
                  return (
                  <div class="share-list-row" key={share.id}>
                    <div class="share-list-main">
                      <div class="share-list-name">{displayName}</div>
                      <div class="share-list-meta">
                        <span>{t(`share.status.${grantStatus}`)}</span>
                        {scopeLabel && <span class="share-list-scope" data-testid="share-list-scope">{scopeLabel}</span>}
                      </div>
                    </div>
                    <div class="share-list-actions">
                      <select
                        class="share-role-select"
                        aria-label={t('share.manage.roleFor', { user: displayName })}
                        value={share.role}
                        disabled={grantStatus !== 'active' || updatingShareId === share.id}
                        onInput={(e) => void handleRoleChange(share, (e.currentTarget as HTMLSelectElement).value as ShareRole)}
                      >
                        <option value="viewer">{t('share.role.viewer')}</option>
                        <option value="participant">{t('share.role.participant')}</option>
                      </select>
                      <ConfirmButton
                        className="share-revoke-btn"
                        confirmClassName="share-revoke-btn"
                        label={t('share.manage.revoke')}
                        confirmLabel={t('share.manage.revokeConfirmShort')}
                        confirmTitle={t('share.manage.revokeConfirm', { user: displayName })}
                        ariaLabel={t('share.manage.revoke')}
                        confirmAriaLabel={t('share.manage.revokeConfirm', { user: displayName })}
                        resetKey={`${selectedTargetKey}:${share.id}`}
                        disabled={grantStatus !== 'active' || updatingShareId === share.id}
                        onConfirm={() => void handleRevoke(share)}
                      />
                    </div>
                  </div>
                  );
                })
              )}
            </div>

            {variant !== 'machine' && (
              <label class="share-private-device-toggle" data-testid="share-private-device-toggle">
                <input
                  type="checkbox"
                  checked={blockPrivateDevices}
                  disabled={policyLoading || policySaving}
                  onChange={() => void handleTogglePrivateDevices()}
                />
                <span class="share-private-device-toggle-text">
                  <span class="share-private-device-toggle-title">{t('share.privateDeviceBlock.label')}</span>
                  <span class="share-private-device-toggle-help">{t('share.privateDeviceBlock.help')}</span>
                </span>
              </label>
            )}
          </div>
        )}

        {hasRemoteDesktopSection && machineSection === 'remote-desktop' && (
          <div
            id="machine-remote-desktop-share-panel"
            class="share-dialog-panel share-dialog-remote-desktop"
            role="tabpanel"
            aria-labelledby="machine-remote-desktop-share-tab"
          >
            <RemoteDesktopOwnerAccess
              hostId={remoteDesktopAccess.hostId}
              endpointLabel={remoteDesktopAccess.endpointLabel}
            />
          </div>
        )}

        <div class="ask-actions">
          <button class="ask-btn-cancel" onClick={onClose}>{t('common.cancel')}</button>
          {(!hasRemoteDesktopSection || machineSection === 'account') && (
            <button
              class="ask-btn-submit"
              disabled={!targetUser.trim() || submitting}
              onClick={submit}
            >
              {submitting ? t('share.creating') : t('share.create')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
