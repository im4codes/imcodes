import type { JSX } from 'preact';
import { useTranslation } from 'react-i18next';

export interface ProCrownGlyphProps {
  size?: number;
  className?: string;
}

/**
 * Crisp royal 3-peak vector crown emblem rendered with zero text nodes so parent
 * `.textContent` checks stay exact across badges, summaries, and controls.
 */
export function ProCrownGlyph({ size = 12, className }: ProCrownGlyphProps): JSX.Element {
  return (
    <svg
      class={className ? `pro-crown-glyph ${className}` : 'pro-crown-glyph'}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M3.5 17.2L2.2 7.8l5.1 4.1L12 5l4.7 6.9 5.1-4.1-1.3 9.4H3.5Z"
        fill="currentColor"
        stroke="currentColor"
        stroke-width="1.35"
        stroke-linejoin="round"
      />
      <rect x="4" y="18.8" width="16" height="2" rx="1" fill="currentColor" />
    </svg>
  );
}

export interface ProAiSummaryBadgeProps {
  size?: number;
  className?: string;
  iconClassName?: string;
  title?: string;
  testId?: string;
}

/**
 * Compact icon-only Obsidian-Gold Crown badge rendered inline on genuinely
 * AI-summarized content (zero literal brackets or extra "AI" letters).
 */
export function ProAiSummaryBadge({
  size = 10,
  className,
  iconClassName,
  title,
  testId,
}: ProAiSummaryBadgeProps): JSX.Element {
  const { t } = useTranslation();
  const label = title ?? t('pro.ai_summary_badge', 'Summarized by IM.codes Pro AI');
  return (
    <span
      class={`pro-ai-summary-badge${className ? ` ${className}` : ''}`}
      data-testid={testId}
      title={label}
      aria-label={label}
      role="img"
    >
      <ProCrownGlyph size={size} className={iconClassName} />
    </span>
  );
}

export interface ProPrestigeButtonProps {
  proUnlocked: boolean;
  label?: string;
  iconOnly?: boolean;
  size?: number;
  className?: string;
  testId?: string;
  title?: string;
  ariaLabel?: string;
  onClick: () => void;
}

/**
 * Obsidian + Champagne Gold Liquid Glass Pro button displaying unlocked Pro
 * prestige or non-intrusive paywall guidance with crisp Crown iconography.
 */
export function ProPrestigeButton({
  proUnlocked,
  label,
  iconOnly = false,
  size = 12,
  className,
  testId,
  title,
  ariaLabel,
  onClick,
}: ProPrestigeButtonProps): JSX.Element {
  const { t } = useTranslation();
  const resolvedLabel = label ?? (proUnlocked ? t('pro.badge_label', 'Pro') : t('pro.try_pro', 'Try Pro'));
  const resolvedAriaLabel = ariaLabel ?? title ?? resolvedLabel;
  return (
    <button
      type="button"
      class={`pro-prestige-btn ${proUnlocked ? 'is-pro-unlocked' : 'is-pro-locked'}${iconOnly ? ' is-icon-only' : ''}${className ? ` ${className}` : ''}`}
      data-testid={testId}
      title={title ?? resolvedAriaLabel}
      aria-label={resolvedAriaLabel}
      onClick={onClick}
    >
      <ProCrownGlyph size={size} />
      {!iconOnly && <span class="pro-prestige-btn-label">{resolvedLabel}</span>}
    </button>
  );
}
