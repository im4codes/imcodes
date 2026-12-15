/**
 * ResetCreditsPopover — shared trigger + viewport-clamped popover panel for
 * account-level quota reset credits (Codex reset credits + AGY banked resets).
 */
import { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { ResetCreditItem, ResetCreditConsumeOutcome } from '@shared/reset-credits.js';

const PANEL_WIDTH = 260;
const PANEL_MARGIN = 8;

export function formatResetCreditExpiry(value: string | undefined, locale?: string): string {
  if (!value) return '';
  const trimmed = value.trim();
  const numeric = /^\d{10,13}$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  const ts = Number.isFinite(numeric)
    ? (trimmed.length <= 10 ? numeric * 1_000 : numeric)
    : Date.parse(trimmed);
  if (Number.isNaN(ts)) return value;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleString();
  }
}

export interface ResetCreditsAuthSection {
  optedIn: boolean;
  onAuthorize: () => void;
  onRevoke: () => void;
}

export interface ResetCreditsPopoverProps {
  i18nPrefix: string;
  connected: boolean;
  open: boolean;
  onOpenChange: (nextOpen: boolean) => void;
  loading: boolean;
  consuming: boolean;
  credits: ResetCreditItem[] | null;
  availableCount: number | null;
  error: string | null;
  outcome: ResetCreditConsumeOutcome | null;
  onRequestList: () => void;
  onConsume: (creditId: string) => void;
  onClearOutcome: () => void;
  authSection?: ResetCreditsAuthSection;
}

export function ResetCreditsPopover({
  i18nPrefix,
  connected,
  open,
  onOpenChange,
  loading,
  consuming,
  credits,
  availableCount,
  error,
  outcome,
  onRequestList,
  onConsume,
  onClearOutcome,
  authSection,
}: ResetCreditsPopoverProps) {
  const { t, i18n } = useTranslation();
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [panelPosition, setPanelPosition] = useState<{ left: number; bottom: number; maxWidth: number; maxHeight: number } | null>(null);

  const updatePanelPosition = useCallback(() => {
    if (typeof window === 'undefined') return;
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const maxWidth = Math.max(120, window.innerWidth - PANEL_MARGIN * 2);
    const width = Math.min(PANEL_WIDTH, maxWidth);
    const desiredLeft = rect.left + (rect.width / 2) - (width / 2);
    const maxLeft = Math.max(PANEL_MARGIN, window.innerWidth - width - PANEL_MARGIN);
    const left = Math.min(Math.max(PANEL_MARGIN, desiredLeft), maxLeft);
    const bottom = Math.max(PANEL_MARGIN, window.innerHeight - rect.top + 4);
    const maxHeight = Math.max(120, rect.top - PANEL_MARGIN - 4);
    setPanelPosition({ left, bottom, maxWidth: width, maxHeight });
  }, []);

  const toggle = useCallback(() => {
    const next = !open;
    if (next) {
      onClearOutcome();
      setConfirmId(null);
      updatePanelPosition();
    }
    onOpenChange(next);
  }, [onClearOutcome, onOpenChange, open, updatePanelPosition]);

  const closeAndFocusTrigger = useCallback(() => {
    onOpenChange(false);
    triggerRef.current?.focus();
  }, [onOpenChange]);

  useLayoutEffect(() => {
    if (!open) return;
    const handleOutsidePress = (event: Event) => {
      const target = event.target as Node | null;
      if (target && (panelRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      onOpenChange(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        closeAndFocusTrigger();
      }
    };
    document.addEventListener('pointerdown', handleOutsidePress, true);
    document.addEventListener('mousedown', handleOutsidePress, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePress, true);
      document.removeEventListener('mousedown', handleOutsidePress, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [closeAndFocusTrigger, onOpenChange, open]);

  useEffect(() => {
    if (!open) {
      setPanelPosition(null);
      setConfirmId(null);
      return;
    }
    updatePanelPosition();
    window.addEventListener('resize', updatePanelPosition);
    window.addEventListener('scroll', updatePanelPosition, true);
    return () => {
      window.removeEventListener('resize', updatePanelPosition);
      window.removeEventListener('scroll', updatePanelPosition, true);
    };
  }, [open, updatePanelPosition]);

  useEffect(() => {
    if (!consuming && outcome !== null) {
      setConfirmId(null);
    }
  }, [consuming, outcome]);

  const outcomeText = outcome ? t(`${i18nPrefix}.outcome_${outcome}`) : null;

  return (
    <div class="codex-credits">
      <button
        ref={triggerRef}
        type="button"
        class="codex-credits-trigger"
        onClick={toggle}
        title={t(`${i18nPrefix}.title`)}
      >
        🎟 {t(`${i18nPrefix}.button`)}
        {availableCount != null ? ` (${availableCount})` : ''}
      </button>
      {open && (
        <div
          ref={panelRef}
          class="codex-credits-panel"
          style={{
            left: panelPosition ? `${panelPosition.left}px` : `${PANEL_MARGIN}px`,
            bottom: panelPosition ? `${panelPosition.bottom}px` : `${PANEL_MARGIN}px`,
            maxWidth: panelPosition ? `${panelPosition.maxWidth}px` : `calc(var(--imcodes-ui-vw, 100vw) - ${PANEL_MARGIN * 2}px)`,
            maxHeight: panelPosition ? `${panelPosition.maxHeight}px` : `calc(var(--imcodes-ui-vh, 100vh) - ${PANEL_MARGIN * 2}px)`,
          }}
        >
          <div class="codex-credits-panel-header">
            <div class="codex-credits-panel-title">{t(`${i18nPrefix}.title`)}</div>
            <div class="codex-credits-panel-actions">
              <button
                type="button"
                class="codex-credits-refresh"
                onClick={onRequestList}
                disabled={loading || consuming || !connected}
                title={t(`${i18nPrefix}.refresh`)}
                aria-label={t(`${i18nPrefix}.refresh`)}
              >
                ↻
              </button>
              <button
                type="button"
                class="codex-credits-close"
                onClick={closeAndFocusTrigger}
                title={t('common.close')}
                aria-label={t('common.close')}
              >
                ×
              </button>
            </div>
          </div>
          {authSection && (
            <div class="reset-credits-auth-banner">
              {!authSection.optedIn ? (
                <>
                  <div class="reset-credits-auth-desc">{t(`${i18nPrefix}.auth_prompt_desc`)}</div>
                  <button
                    type="button"
                    class="reset-credits-auth-btn"
                    onClick={() => {
                      if (typeof window === 'undefined' || window.confirm(t(`${i18nPrefix}.auth_confirm`))) {
                        authSection.onAuthorize();
                      }
                    }}
                    disabled={!connected || loading || consuming}
                  >
                    {t(`${i18nPrefix}.auth_enable`)}
                  </button>
                </>
              ) : (
                <div class="reset-credits-auth-active">
                  <span>{t(`${i18nPrefix}.auth_enabled`)}</span>
                  <button
                    type="button"
                    class="reset-credits-auth-revoke"
                    onClick={authSection.onRevoke}
                    disabled={!connected || consuming}
                  >
                    {t(`${i18nPrefix}.auth_revoke`)}
                  </button>
                </div>
              )}
            </div>
          )}
          {loading && <div style={{ color: 'var(--light-text-muted, #9ca3af)' }}>{t(`${i18nPrefix}.loading`)}</div>}
          {!loading && error && (
            <div style={{ color: 'var(--light-danger, #f87171)' }}>
              {t(`${i18nPrefix}.error_${error}`, { defaultValue: t(`${i18nPrefix}.error_generic`) })}
            </div>
          )}
          {!loading && !error && credits && credits.length === 0 && (
            <div style={{ color: 'var(--light-text-muted, #9ca3af)' }}>{t(`${i18nPrefix}.none`)}</div>
          )}
          {!loading && credits && credits.map((c) => {
            const isAvailable = c.status === 'available' && c.claimable !== false;
            const isIneligible = !isAvailable && (c.claimable === false || c.status === 'ineligible');
            const statusText = t(`${i18nPrefix}.status_${c.status}`, { defaultValue: c.status });
            const expiresSuffix = c.expiresAt
              ? ` · ${t(`${i18nPrefix}.expires`, { date: formatResetCreditExpiry(c.expiresAt, i18n.resolvedLanguage ?? i18n.language) })}`
              : '';
            const needsAuthToClaim = Boolean(authSection && !authSection.optedIn);

            return (
              <div key={c.id} class="codex-credits-item" style={{ padding: '4px 0', borderTop: '1px solid var(--light-border, #374151)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--light-text, #e5e7eb)' }}>
                  <span>{c.title || t(`${i18nPrefix}.item_default_title`)}</span>
                  {c.remainingCount != null && c.remainingCount > 1 && (
                    <span class="reset-credits-count-badge">×{c.remainingCount}</span>
                  )}
                </div>
                <div style={{ color: 'var(--light-text-muted, #9ca3af)', fontSize: 10 }}>
                  {statusText}{expiresSuffix}
                </div>
                {c.bucketIds && c.bucketIds.length > 0 && (
                  <div class="reset-credits-buckets">
                    {c.bucketIds.map((bucketId) => (
                      <span key={bucketId} class="reset-credits-bucket-tag">{bucketId}</span>
                    ))}
                  </div>
                )}
                {isAvailable && needsAuthToClaim && (
                  <div style={{ marginTop: 4 }}>
                    <button type="button" class="reset-credits-disabled-btn" disabled>
                      {t(`${i18nPrefix}.reset_now`)}
                    </button>
                    <div class="reset-credits-ineligible-reason">
                      {t(`${i18nPrefix}.auth_needed_to_claim`)}
                    </div>
                  </div>
                )}
                {isAvailable && !needsAuthToClaim && (
                  confirmId === c.id ? (
                    <div style={{ marginTop: 4, display: 'flex', gap: 6, alignItems: 'center' }}>
                      <span style={{ color: 'var(--light-warn, #fbbf24)', fontSize: 10 }}>{t(`${i18nPrefix}.confirm`)}</span>
                      <button
                        type="button"
                        onClick={() => onConsume(c.id)}
                        disabled={!connected || consuming}
                        style={{ background: '#dc2626', color: '#fff', border: 'none', borderRadius: 4, padding: '2px 8px', cursor: 'pointer', fontSize: 10 }}
                      >
                        {consuming ? t(`${i18nPrefix}.consuming`) : t(`${i18nPrefix}.confirm_yes`)}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmId(null)}
                        disabled={consuming}
                        style={{ background: 'none', color: 'var(--light-text-muted, #9ca3af)', border: 'none', cursor: 'pointer', fontSize: 10 }}
                      >
                        {t(`${i18nPrefix}.cancel`)}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={!connected || consuming}
                      onClick={() => { onClearOutcome(); setConfirmId(c.id); }}
                      style={{ marginTop: 4, background: 'var(--light-bg-muted, #374151)', color: 'var(--light-text, #e5e7eb)', border: 'none', borderRadius: 4, padding: '2px 8px', cursor: 'pointer', fontSize: 10 }}
                    >
                      {t(`${i18nPrefix}.reset_now`)}
                    </button>
                  )
                )}
                {isIneligible && (
                  <div style={{ marginTop: 4 }}>
                    <button type="button" class="reset-credits-disabled-btn" disabled>
                      {t(`${i18nPrefix}.reset_now`)}
                    </button>
                    <div class="reset-credits-ineligible-reason">
                      {t(`${i18nPrefix}.ineligible_${c.ineligibleReason ?? 'generic'}`, {
                        defaultValue: t(`${i18nPrefix}.ineligible_generic`),
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          {outcomeText && (
            <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid var(--light-border, #374151)', color: outcome === 'reset' ? 'var(--light-success, #34d399)' : 'var(--light-warn, #fbbf24)', fontSize: 10 }}>
              {outcomeText}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
