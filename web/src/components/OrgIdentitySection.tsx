import { useEffect, useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  resolveOrgUnitAncestorChain,
  resolveSessionOrgUnitId,
  type OrgUnitBindingTargetType,
} from '@shared/org-units.js';
import {
  isCanonicalProjectIdentityKey,
  sessionIdentitySessionKey,
} from '@shared/session-identity.js';
import { upsertOrgUnitBindingApi } from '../org-units-api.js';
import { applyOrgUnitsSnapshot, sortOrgUnits, useOrgUnitsSnapshot } from '../stores/org-units-store.js';
import { resolveOrgUnitErrorMessage } from './org-unit-errors.js';

export interface OrgIdentitySectionProps {
  serverId: string;
  sessionName?: string;
  parentSession?: string | null;
  projectKey?: string;
  canonicalProjectKey?: string;
  accountUserId?: string | null;
  relayOrigin?: string | null;
  disabled?: boolean;
  onOpenOrgManager?: (initialUnitId?: string | null) => void;
}

export function OrgIdentitySection({
  serverId,
  sessionName,
  parentSession,
  projectKey,
  canonicalProjectKey,
  accountUserId,
  relayOrigin,
  disabled = false,
  onOpenOrgManager,
}: OrgIdentitySectionProps) {
  const { t } = useTranslation();
  const { units, bindings } = useOrgUnitsSnapshot({ accountUserId, relayOrigin });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const isSubSession = Boolean(parentSession?.trim());
  const orderedUnits = useMemo(() => sortOrgUnits(units), [units]);

  const unitById = useMemo(
    () => new Map(units.map((u) => [u.id, u])),
    [units],
  );

  const rawCanonicalKey = canonicalProjectKey?.trim() || '';
  const cleanCanonicalKey = isCanonicalProjectIdentityKey(rawCanonicalKey) ? rawCanonicalKey : '';
  const cleanProjectKey = projectKey?.trim() || (!cleanCanonicalKey ? rawCanonicalKey : '');
  const effectiveProjectKey = cleanCanonicalKey || cleanProjectKey;

  const resolvedUnitId = useMemo(
    () => resolveSessionOrgUnitId(bindings, {
      serverId,
      sessionName,
      parentSession,
      projectKey: cleanProjectKey || undefined,
      canonicalProjectKey: cleanCanonicalKey || undefined,
    }),
    [bindings, cleanCanonicalKey, cleanProjectKey, parentSession, serverId, sessionName],
  );

  const directSessionKey = serverId && sessionName ? sessionIdentitySessionKey(serverId, sessionName) : '';
  const directSessionBinding = useMemo(
    () => (directSessionKey
      ? bindings.find((b) => b.targetType === ORG_UNIT_BINDING_TARGET_TYPES.SESSION && b.targetKey === directSessionKey)
      : undefined),
    [bindings, directSessionKey],
  );

  const parentSessionKey = serverId && parentSession?.trim()
    ? sessionIdentitySessionKey(serverId, parentSession.trim())
    : '';
  const inheritedFromParent = Boolean(
    isSubSession
    && !directSessionBinding
    && parentSessionKey
    && bindings.some((b) => b.targetType === ORG_UNIT_BINDING_TARGET_TYPES.SESSION && b.targetKey === parentSessionKey),
  );

  const resolvedProjectBinding = useMemo(() => {
    if (cleanCanonicalKey) {
      const hit = bindings.find(
        (b) => b.targetType === ORG_UNIT_BINDING_TARGET_TYPES.PROJECT && b.targetKey === cleanCanonicalKey,
      );
      if (hit) return hit;
    }
    if (cleanProjectKey && cleanProjectKey !== cleanCanonicalKey) {
      return bindings.find(
        (b) => b.targetType === ORG_UNIT_BINDING_TARGET_TYPES.PROJECT && b.targetKey === cleanProjectKey,
      );
    }
    return undefined;
  }, [bindings, cleanCanonicalKey, cleanProjectKey]);

  const hasBothScopes = Boolean(directSessionKey && effectiveProjectKey);
  const [manualScope, setManualScope] = useState<OrgUnitBindingTargetType | null>(null);

  useEffect(() => {
    setManualScope(null);
  }, [directSessionKey, effectiveProjectKey]);

  const defaultScope: OrgUnitBindingTargetType = directSessionBinding
    ? ORG_UNIT_BINDING_TARGET_TYPES.SESSION
    : (resolvedProjectBinding
      ? ORG_UNIT_BINDING_TARGET_TYPES.PROJECT
      : ORG_UNIT_BINDING_TARGET_TYPES.SESSION);

  const ancestorChain = useMemo(
    () => resolveOrgUnitAncestorChain(units, resolvedUnitId),
    [resolvedUnitId, units],
  );

  const activeScope: OrgUnitBindingTargetType = hasBothScopes
    ? (manualScope ?? defaultScope)
    : (directSessionKey ? ORG_UNIT_BINDING_TARGET_TYPES.SESSION : ORG_UNIT_BINDING_TARGET_TYPES.PROJECT);

  const activeSelectValue = activeScope === ORG_UNIT_BINDING_TARGET_TYPES.SESSION
    ? (directSessionBinding?.unitId ?? '')
    : (resolvedProjectBinding?.unitId ?? '');

  const activeTargetKey = activeScope === ORG_UNIT_BINDING_TARGET_TYPES.SESSION
    ? directSessionKey
    : (resolvedProjectBinding?.targetKey ?? effectiveProjectKey);

  const canBindHere = !isSubSession && !disabled && !saving && Boolean(activeTargetKey);

  const inheritedProjectUnit = !directSessionBinding && resolvedProjectBinding
    ? unitById.get(resolvedProjectBinding.unitId) ?? null
    : null;

  const handleBindChange = async (nextUnitId: string) => {
    if (!canBindHere || !activeTargetKey) return;
    // Clearing session scope when there is no direct session binding must never delete project bindings.
    if (
      activeScope === ORG_UNIT_BINDING_TARGET_TYPES.SESSION
      && !nextUnitId
      && !directSessionBinding
    ) {
      return;
    }
    if (
      activeScope === ORG_UNIT_BINDING_TARGET_TYPES.PROJECT
      && !nextUnitId
      && !resolvedProjectBinding
    ) {
      return;
    }
    setSaving(true);
    setError('');
    try {
      const res = await upsertOrgUnitBindingApi({
        targetType: activeScope,
        targetKey: activeScope === ORG_UNIT_BINDING_TARGET_TYPES.SESSION
          ? directSessionKey
          : (!nextUnitId && resolvedProjectBinding ? resolvedProjectBinding.targetKey : (cleanCanonicalKey || resolvedProjectBinding?.targetKey || cleanProjectKey)),
        unitId: nextUnitId || null,
      });
      applyOrgUnitsSnapshot(res.snapshot, { accountUserId, relayOrigin });
    } catch (err) {
      setError(resolveOrgUnitErrorMessage(t, err));
    } finally {
      setSaving(false);
    }
  };

  if (units.length === 0 && !onOpenOrgManager) {
    return null;
  }

  return (
    <div class="org-identity-section" data-testid="org-identity-section">
      <div class="org-identity-header">
        <span class="org-identity-title">{t('orgUnits.identity.chainTitle')}</span>
        {onOpenOrgManager && (
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            data-testid="org-identity-manage-btn"
            onClick={() => onOpenOrgManager(resolvedUnitId)}
          >
            {t('orgUnits.identity.manageOrg')}
          </button>
        )}
      </div>

      <div class="org-chain-preview" data-testid="org-identity-chain">
        <span class="org-chain-chip">{t('session.identityScope_user')}</span>
        {ancestorChain.map((item) => (
          <span key={item.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span class="org-chain-sep" aria-hidden="true">›</span>
            <span class="org-chain-chip is-current">
              <span>{t(`orgUnits.kind.${item.kind}`)}</span>
              <span>{item.name}</span>
            </span>
          </span>
        ))}
        <span class="org-chain-sep" aria-hidden="true">›</span>
        <span class="org-chain-chip">{t('session.identityScope_project')}</span>
        <span class="org-chain-sep" aria-hidden="true">›</span>
        <span class="org-chain-chip">{t('session.identityScope_pair')}</span>
        <span class="org-chain-sep" aria-hidden="true">›</span>
        <span class="org-chain-chip">{t('session.identityScope_session')}</span>
      </div>

      {isSubSession ? (
        <div class="org-form-label" data-testid="org-identity-sub-readonly">
          {inheritedFromParent
            ? t('orgUnits.identity.inheritedFromParent')
            : inheritedProjectUnit
              ? t('orgUnits.identity.inheritedFromProject', { name: inheritedProjectUnit.name })
              : t('orgUnits.identity.subSessionReadOnly')}
        </div>
      ) : units.length > 0 ? (
        <>
          <div class="org-identity-controls">
            {hasBothScopes && (
              <select
                class="input org-identity-scope-select"
                aria-label={t('orgUnits.identity.scopeLabel')}
                data-testid="org-identity-scope-select"
                value={activeScope}
                disabled={disabled || saving}
                onChange={(e) => {
                  setManualScope((e.target as HTMLSelectElement).value as OrgUnitBindingTargetType);
                  setError('');
                }}
              >
                <option value={ORG_UNIT_BINDING_TARGET_TYPES.SESSION}>{t('orgUnits.identity.scopeSession')}</option>
                <option value={ORG_UNIT_BINDING_TARGET_TYPES.PROJECT}>{t('orgUnits.identity.scopeProject')}</option>
              </select>
            )}
            <select
              class="input"
              aria-label={t('orgUnits.identity.bindSelectAria')}
              data-testid="org-identity-bind-select"
              value={activeSelectValue}
              disabled={!canBindHere}
              onChange={(e) => { void handleBindChange((e.target as HTMLSelectElement).value); }}
            >
              <option value="">{t('orgUnits.identity.unboundOption')}</option>
              {orderedUnits.map((unit) => (
                <option key={unit.id} value={unit.id}>
                  {`${t(`orgUnits.kind.${unit.kind}`)} · ${unit.name}`}
                </option>
              ))}
            </select>
          </div>
          {activeScope === ORG_UNIT_BINDING_TARGET_TYPES.SESSION && inheritedProjectUnit && (
            <div class="org-form-label" data-testid="org-identity-inherited-hint">
              {t('orgUnits.identity.inheritedFromProject', { name: inheritedProjectUnit.name })}
            </div>
          )}
        </>
      ) : (
        <div class="org-form-label">{t('orgUnits.identity.noUnitsYet')}</div>
      )}

      {error && <div class="org-error-banner" role="alert">{error}</div>}
    </div>
  );
}
