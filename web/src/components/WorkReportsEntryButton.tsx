import { useEffect, useState } from 'preact/hooks';
import {
  getWorkReportsBadgeState,
  refreshWorkReportCounts,
  subscribeWorkReportsStore,
  type WorkReportsBadgeState,
} from '../work-reports-store.js';

export function WorkReportsGlyphIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2" />
      <rect x="9" y="3" width="6" height="4" rx="1" />
      <path d="M9 12h6" />
      <path d="M9 16h4" />
    </svg>
  );
}

/**
 * Leaf subscriber button for the Work Reports entry badge so badge count
 * updates only re-render this button, never the root `App()` component tree.
 */
export function WorkReportsEntryButton({
  className,
  testId,
  badgeTestId,
  active,
  title,
  ariaLabel,
  enabled = true,
  onClick,
}: {
  className: string;
  testId: string;
  badgeTestId: string;
  active: boolean;
  title: string;
  ariaLabel: string;
  enabled?: boolean;
  onClick: () => void;
}) {
  const [badge, setBadge] = useState<Pick<WorkReportsBadgeState, 'unread' | 'needsDecision' | 'failedOrAttention'>>(() => {
    const snap = getWorkReportsBadgeState();
    return {
      unread: snap.unread,
      needsDecision: snap.needsDecision,
      failedOrAttention: snap.failedOrAttention,
    };
  });

  useEffect(() => {
    const sync = (snap: WorkReportsBadgeState) => {
      setBadge((prev) => (
        prev.unread === snap.unread
        && prev.needsDecision === snap.needsDecision
        && prev.failedOrAttention === snap.failedOrAttention
          ? prev
          : {
              unread: snap.unread,
              needsDecision: snap.needsDecision,
              failedOrAttention: snap.failedOrAttention,
            }
      ));
    };
    const unsubscribe = subscribeWorkReportsStore(sync);
    sync(getWorkReportsBadgeState());
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refreshWorkReportCounts();
    const onFocus = () => {
      void refreshWorkReportCounts();
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void refreshWorkReportCounts();
      }
    };
    if (typeof window !== 'undefined') window.addEventListener('focus', onFocus);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled]);

  const hasAttention = badge.needsDecision > 0 || badge.failedOrAttention > 0;
  const rawCount = badge.needsDecision > 0 ? badge.needsDecision : badge.unread;
  const displayCount = rawCount > 99 ? '99+' : String(rawCount);

  return (
    <button
      type="button"
      class={`${className}${hasAttention ? ' is-attention' : ''}`}
      data-testid={testId}
      onClick={onClick}
      title={title}
      aria-label={ariaLabel}
      aria-pressed={active}
    >
      <WorkReportsGlyphIcon size={16} />
      {rawCount > 0 && (
        <span class="work-reports-badge" data-testid={badgeTestId}>
          {displayCount}
        </span>
      )}
    </button>
  );
}
