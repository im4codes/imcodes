import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  LEGACY_PREF_CLEANUP_DISPOSITIONS,
  applyLegacyPreferencesCleanupToIdentity,
  type LegacyPreferenceCleanupDisposition,
  type LegacyPreferenceCleanupItem,
} from '@shared/important-memory-compaction.js';
import {
  applyLegacyPreferencesCleanupApi,
  previewLegacyPreferencesCleanupApi,
  type CompactionApiError,
} from './important-memory-compaction-api.js';

export interface LegacyPreferencesCleanupSectionProps {
  serverId?: string | null;
  projectKey?: string | null;
  canonicalProjectKey?: string | null;
  accountUserId?: string | null;
  sharedSession?: boolean;
}

/**
 * Atomic preview-and-confirm cleanup for legacy `IMCODES_PROJECT_PREFERENCES`
 * blocks inside `<project>` identity. Preview uses daemon subscription LLM
 * classification (deterministic fallback); apply runs in ONE Postgres transaction
 * with `expectedRevision` / `expectedContentHash` CAS checks.
 */
export function LegacyPreferencesCleanupSection({
  serverId = null,
  projectKey = null,
  canonicalProjectKey = null,
  accountUserId = null,
  sharedSession = false,
}: LegacyPreferencesCleanupSectionProps) {
  const { t } = useTranslation();
  const effectiveProject = canonicalProjectKey?.trim() || projectKey?.trim() || '';
  const cleanServerId = serverId?.trim() || '';

  const [identityContent, setIdentityContent] = useState<string>('');
  const [identityScopeKey, setIdentityScopeKey] = useState<string>('');
  const [identityRevision, setIdentityRevision] = useState<number | null>(null);
  const [identityContentHash, setIdentityContentHash] = useState<string | null>(null);
  const [items, setItems] = useState<LegacyPreferenceCleanupItem[]>([]);
  const [hasBlock, setHasBlock] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [doneSummary, setDoneSummary] = useState<string | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!modalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const overlays = document.querySelectorAll('.dialog-overlay');
      if (overlays.length > 0 && overlays[overlays.length - 1] !== overlayRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      if (!applying) setModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen, applying]);

  const mutationOpts = useMemo(() => ({
    serverId: cleanServerId || null,
    accountUserId,
    sharedSession,
  }), [cleanServerId, accountUserId, sharedSession]);

  const loadPreview = useCallback(async () => {
    if (!cleanServerId || !effectiveProject) {
      setHasBlock(false);
      setItems([]);
      return;
    }
    try {
      const preview = await previewLegacyPreferencesCleanupApi(effectiveProject, mutationOpts);
      setIdentityContent(preview.content ?? '');
      setIdentityScopeKey(preview.scopeKey || effectiveProject);
      setIdentityRevision(preview.identityRevision ?? null);
      setIdentityContentHash(preview.identityContentHash ?? null);
      setHasBlock(preview.hasBlock && preview.items.length > 0);
      setItems(preview.items);
    } catch {
      setHasBlock(false);
      setItems([]);
    }
  }, [cleanServerId, effectiveProject, mutationOpts]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  const previewResult = useMemo(
    () => applyLegacyPreferencesCleanupToIdentity(identityContent, items),
    [identityContent, items],
  );

  const counts = useMemo(() => {
    let keep = 0;
    let migrate = 0;
    let discard = 0;
    for (const item of items) {
      if (item.disposition === LEGACY_PREF_CLEANUP_DISPOSITIONS.KEEP_IDENTITY) keep += 1;
      else if (item.disposition === LEGACY_PREF_CLEANUP_DISPOSITIONS.MIGRATE_MEMORY) migrate += 1;
      else discard += 1;
    }
    return { keep, migrate, discard };
  }, [items]);

  const setItemDisposition = (id: string, disposition: LegacyPreferenceCleanupDisposition) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, disposition } : it)));
  };

  const handleConfirmCleanup = async () => {
    if (applying || !cleanServerId || !effectiveProject) return;
    setApplying(true);
    setError(null);
    try {
      const res = await applyLegacyPreferencesCleanupApi(
        {
          scopeKey: identityScopeKey || effectiveProject,
          expectedRevision: identityRevision,
          expectedContentHash: identityContentHash,
          items,
        },
        mutationOpts,
      );
      if (!res.ok) {
        setError(t('memoryCenter.legacyCleanup.errIdentityChanged'));
        return;
      }
      setModalOpen(false);
      setHasBlock(false);
      setItems([]);
      setDoneSummary(t('memoryCenter.legacyCleanup.doneSummary', {
        keep: counts.keep,
        migrate: counts.migrate,
        discard: counts.discard,
      }));
    } catch (err) {
      const code = (err as CompactionApiError | undefined)?.errorCode;
      setError(
        code === 'important_memory_field_too_long'
          ? t('memoryCenter.compaction.errTooLong')
          : t('memoryCenter.actionFailed'),
      );
    } finally {
      setApplying(false);
    }
  };

  return (
    <>
      {doneSummary && (
        <div class="mc-compaction-toast is-ok" data-testid="mc-legacy-cleanup-done" role="status">
          <span>{doneSummary}</span>
          <button type="button" class="mc-btn mc-btn-ghost mc-btn-xs" onClick={() => setDoneSummary(null)}>×</button>
        </div>
      )}

      {hasBlock && (
        <div class="mc-legacy-banner" data-testid="mc-legacy-cleanup-banner">
          <div class="mc-legacy-banner-text">
            <strong>{t('memoryCenter.legacyCleanup.bannerTitle')}</strong>
            <span>{t('memoryCenter.legacyCleanup.bannerDesc', { count: items.length })}</span>
          </div>
          <button
            type="button"
            class="mc-btn mc-btn-primary mc-btn-sm"
            data-testid="mc-legacy-cleanup-open-btn"
            onClick={() => {
              setError(null);
              setModalOpen(true);
            }}
          >
            {t('memoryCenter.legacyCleanup.previewBtn')}
          </button>
        </div>
      )}

      {modalOpen && createPortal(
        <div
          ref={overlayRef}
          class="dialog-overlay session-settings-child-overlay mc-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('memoryCenter.legacyCleanup.modalTitle')}
          data-testid="mc-legacy-cleanup-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !applying) {
              e.stopPropagation();
              setModalOpen(false);
            }
          }}
        >
          <div class="mc-legacy-modal">
            <header class="mc-header">
              <div class="mc-title-group">
                <h3 class="mc-title">{t('memoryCenter.legacyCleanup.modalTitle')}</h3>
                <span class="mc-subtitle">
                  {t('memoryCenter.legacyCleanup.countsSummary', counts)}
                </span>
              </div>
              <button
                type="button"
                class="mc-close-btn"
                disabled={applying}
                aria-label={t('common.close', 'Close')}
                onClick={() => setModalOpen(false)}
              >
                ×
              </button>
            </header>

            <div class="mc-legacy-modal-body">
              {error && (
                <div class="mc-error-banner" role="alert">
                  <span>{error}</span>
                </div>
              )}

              <div class="mc-legacy-item-list">
                {items.map((item) => (
                  <div key={item.id} class="mc-legacy-item-row" data-testid="mc-legacy-cleanup-item">
                    <div class="mc-legacy-item-text">
                      <p class="mc-legacy-item-raw">{item.rawText}</p>
                      <span class="mc-legacy-item-reason">
                        {t(`memoryCenter.legacyCleanup.reason_${item.reasonCode ?? 'decision_note'}`, { defaultValue: item.reason })}
                      </span>
                    </div>
                    <select
                      class="mc-select mc-legacy-select"
                      aria-label={t('memoryCenter.legacyCleanup.dispositionAria')}
                      value={item.disposition}
                      onChange={(e) => setItemDisposition(
                        item.id,
                        (e.currentTarget as HTMLSelectElement).value as LegacyPreferenceCleanupDisposition,
                      )}
                    >
                      <option value={LEGACY_PREF_CLEANUP_DISPOSITIONS.KEEP_IDENTITY}>
                        {t('memoryCenter.legacyCleanup.optKeep')}
                      </option>
                      <option value={LEGACY_PREF_CLEANUP_DISPOSITIONS.MIGRATE_MEMORY}>
                        {t('memoryCenter.legacyCleanup.optMigrate')}
                      </option>
                      <option value={LEGACY_PREF_CLEANUP_DISPOSITIONS.DISCARD}>
                        {t('memoryCenter.legacyCleanup.optDiscard')}
                      </option>
                    </select>
                  </div>
                ))}
              </div>

              <div class="mc-legacy-diff">
                <h4 class="mc-legacy-diff-title">{t('memoryCenter.legacyCleanup.diffTitle')}</h4>
                <pre class="mc-legacy-diff-pre" data-testid="mc-legacy-cleanup-diff">
                  {previewResult.content || t('memoryCenter.legacyCleanup.diffEmpty')}
                </pre>
              </div>
            </div>

            <footer class="mc-legacy-modal-footer">
              <button
                type="button"
                class="mc-btn mc-btn-ghost mc-btn-sm"
                disabled={applying}
                onClick={() => setModalOpen(false)}
              >
                {t('common.cancel', 'Cancel')}
              </button>
              <button
                type="button"
                class="mc-btn mc-btn-primary mc-btn-sm"
                disabled={applying}
                data-testid="mc-legacy-cleanup-confirm-btn"
                onClick={() => { void handleConfirmCleanup(); }}
              >
                {applying
                  ? t('memoryCenter.legacyCleanup.applying')
                  : t('memoryCenter.legacyCleanup.confirmBtn')}
              </button>
            </footer>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
