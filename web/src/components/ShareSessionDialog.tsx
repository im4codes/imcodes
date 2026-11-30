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
  isParticipantRole,
  shareTargetKey,
  type ShareDialogTarget,
  type ShareGrantSummary,
  type ShareRole,
  type ShareTarget,
} from '../tab-sharing-ui.js';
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

function countActiveShares(shares: readonly ShareGrantSummary[]): number {
  let count = 0;
  for (const share of shares) {
    if (share.status === 'active') count += 1;
  }
  return count;
}

function countActiveSharesForTarget(
  shares: readonly ShareGrantSummary[] | undefined,
  targetKey: string | null,
): number {
  if (!shares || !targetKey) return 0;
  let count = 0;
  for (const share of shares) {
    if (share.status === 'active' && shareTargetKey(share.target) === targetKey) {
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

  const [targetChoice, setTargetChoice] = useState<TargetChoice>(() => (
    resolveInitialTargetChoice(stableFixedTarget, existingServerShares, currentTabKey, serverKey)
  ));
  const [machineSection, setMachineSection] = useState<MachineShareSection>(initialMachineSection);
  const [role, setRole] = useState<ShareRole>('viewer');
  const [targetUser, setTargetUser] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shares, setShares] = useState<ShareGrantSummary[]>([]);
  const [syncedActiveCounts, setSyncedActiveCounts] = useState<Record<string, number>>({});
  const [sharesLoading, setSharesLoading] = useState(false);
  const [updatingShareId, setUpdatingShareId] = useState<string | null>(null);
  const [blockPrivateDevices, setBlockPrivateDevices] = useState(false);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policySaving, setPolicySaving] = useState(false);
  const accountTabRef = useRef<HTMLButtonElement>(null);
  const remoteDesktopTabRef = useRef<HTMLButtonElement>(null);
  const loadGenerationRef = useRef(0);
  const sharesRef = useRef<ShareGrantSummary[]>(shares);
  sharesRef.current = shares;
  const prevDialogScopeRef = useRef(dialogScopeIdentity);
  const hasRemoteDesktopSection = variant === 'machine' && remoteDesktopAccess !== undefined;

  const selectedTarget = useMemo<ShareTarget>(() => (
    stableFixedTarget ?? (targetChoice === 'server' ? serverTarget : currentTabTarget)
  ), [stableFixedTarget, targetChoice, serverTarget, currentTabTarget]);
  const selectedTargetKey = shareTargetKey(selectedTarget);

  useEffect(() => {
    if (prevDialogScopeRef.current === dialogScopeIdentity) return;
    prevDialogScopeRef.current = dialogScopeIdentity;
    loadGenerationRef.current += 1;
    sharesRef.current = [];
    setShares([]);
    setSyncedActiveCounts({});
    setError(null);
    setTargetChoice(resolveInitialTargetChoice(stableFixedTarget, existingServerShares, currentTabKey, serverKey));
  }, [dialogScopeIdentity, stableFixedTarget, existingServerShares, currentTabKey, serverKey]);

  useEffect(() => {
    setSyncedActiveCounts({});
  }, [existingServerShares]);

  const commitSharesForTarget = useCallback((nextShares: ShareGrantSummary[], targetKey: string | null) => {
    sharesRef.current = nextShares;
    setShares(nextShares);
    if (!targetKey) return;
    const activeCount = countActiveShares(nextShares);
    setSyncedActiveCounts((prev) => (prev[targetKey] === activeCount ? prev : { ...prev, [targetKey]: activeCount }));
  }, []);

  const currentTabActiveCount = currentTabKey
    ? (syncedActiveCounts[currentTabKey] ?? countActiveSharesForTarget(existingServerShares, currentTabKey))
    : 0;
  const serverActiveCount = serverKey
    ? (syncedActiveCounts[serverKey] ?? countActiveSharesForTarget(existingServerShares, serverKey))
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
    const requestedKey = selectedTargetKey;
    setSharesLoading(true);
    setError(null);
    try {
      const fetched = await listSharesForTarget(target.serverId, selectedTarget);
      if (generation !== loadGenerationRef.current) return;
      commitSharesForTarget(fetched, requestedKey);
    } catch (err) {
      if (generation !== loadGenerationRef.current) return;
      sharesRef.current = [];
      setShares([]);
      setError(formatShareError(err));
    } finally {
      if (generation === loadGenerationRef.current) {
        setSharesLoading(false);
      }
    }
  }, [commitSharesForTarget, selectedTarget, selectedTargetKey, target.serverId]);

  useEffect(() => {
    void loadShares();
  }, [loadShares]);

  useEffect(() => {
    if (variant === 'machine' || typeof getMyServerPrivateDevicePolicy !== 'function') return;
    const req = getMyServerPrivateDevicePolicy(target.serverId);
    if (!req || typeof req.then !== 'function') return;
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
    const next = !blockPrivateDevices;
    setPolicySaving(true);
    setError(null);
    setBlockPrivateDevices(next);
    try {
      const res = await updateMyServerPrivateDevicePolicy(target.serverId, next);
      setBlockPrivateDevices(res.blockPrivateDevices === true);
    } catch (err) {
      setBlockPrivateDevices(!next);
      setError(formatShareError(err));
    } finally {
      setPolicySaving(false);
    }
  }, [blockPrivateDevices, policyLoading, policySaving, target.serverId]);

  const submit = useCallback(async () => {
    const trimmedUser = targetUser.trim();
    if (!trimmedUser || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const share = await createShare(target.serverId, {
        target: selectedTarget,
        targetUserId: trimmedUser,
        role,
      });
      setTargetUser('');
      const nextShares = [share, ...sharesRef.current.filter((item) => item.id !== share.id)];
      commitSharesForTarget(nextShares, selectedTargetKey);
      onSharesChanged?.();
    } catch (err) {
      setError(formatShareError(err));
    } finally {
      setSubmitting(false);
    }
  }, [commitSharesForTarget, onSharesChanged, role, selectedTarget, selectedTargetKey, submitting, target.serverId, targetUser]);

  const replaceShare = useCallback((nextShare: ShareGrantSummary) => {
    const nextShares = sharesRef.current.map((item) => (item.id === nextShare.id ? nextShare : item));
    commitSharesForTarget(nextShares, selectedTargetKey);
  }, [commitSharesForTarget, selectedTargetKey]);

  const handleRoleChange = useCallback(async (share: ShareGrantSummary, nextRole: ShareRole) => {
    if (share.role === nextRole || updatingShareId) return;
    setUpdatingShareId(share.id);
    setError(null);
    try {
      replaceShare(await updateShare(target.serverId, share.id, { role: nextRole }));
      onSharesChanged?.();
    } catch (err) {
      setError(formatShareError(err));
    } finally {
      setUpdatingShareId(null);
    }
  }, [onSharesChanged, replaceShare, target.serverId, updatingShareId]);

  const handleRevoke = useCallback(async (share: ShareGrantSummary) => {
    if (updatingShareId) return;
    const displayName = getGrantDisplayName(share);
    if (!window.confirm(t('share.manage.revokeConfirm', { user: displayName }))) return;
    setUpdatingShareId(share.id);
    setError(null);
    try {
      replaceShare(await revokeShare(target.serverId, share.id));
      onSharesChanged?.();
    } catch (err) {
      setError(formatShareError(err));
    } finally {
      setUpdatingShareId(null);
    }
  }, [onSharesChanged, replaceShare, t, target.serverId, updatingShareId]);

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
                    onChange={() => setTargetChoice('current-tab')}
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
                    onChange={() => setTargetChoice('server')}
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
                  onClick={() => setTargetChoice('server')}
                >
                  {t('share.list.coveredByServer', { count: serverActiveCount })}
                </button>
              )}
              {sharesLoading ? (
                <div class="share-list-empty">{t('common.loading')}</div>
              ) : shares.length === 0 ? (
                <div class="share-list-empty">{t('share.list.empty')}</div>
              ) : (
                shares.map((share) => {
                  const scopeKind = share.target?.kind ?? selectedTarget.kind;
                  const scopeLabel = share.targetLabel?.trim()
                    || (variant !== 'machine'
                      ? t(scopeKind === 'server' ? 'share.target.server' : 'share.target.currentTab')
                      : '');
                  return (
                  <div class="share-list-row" key={share.id}>
                    <div class="share-list-main">
                      <div class="share-list-name">{getGrantDisplayName(share)}</div>
                      <div class="share-list-meta">
                        <span>{t(`share.status.${share.status}`)}</span>
                        {scopeLabel && <span class="share-list-scope" data-testid="share-list-scope">{scopeLabel}</span>}
                      </div>
                    </div>
                    <div class="share-list-actions">
                      <select
                        class="share-role-select"
                        aria-label={t('share.manage.roleFor', { user: getGrantDisplayName(share) })}
                        value={share.role}
                        disabled={share.status !== 'active' || updatingShareId === share.id}
                        onInput={(e) => void handleRoleChange(share, (e.currentTarget as HTMLSelectElement).value as ShareRole)}
                      >
                        <option value="viewer">{t('share.role.viewer')}</option>
                        <option value="participant">{t('share.role.participant')}</option>
                      </select>
                      <button
                        class="share-revoke-btn"
                        type="button"
                        disabled={share.status !== 'active' || updatingShareId === share.id}
                        onClick={() => void handleRevoke(share)}
                      >
                        {t('share.manage.revoke')}
                      </button>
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
