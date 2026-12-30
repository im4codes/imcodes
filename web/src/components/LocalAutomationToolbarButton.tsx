import { useTranslation } from 'react-i18next';
import { getPcAppBridge } from '../native-platform.js';

export function LocalAutomationGlyphIcon({ size = 16 }: { size?: number }) {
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
      <path d="M4 7h10" />
      <path d="M18 7h2" />
      <circle cx="16" cy="7" r="2" />
      <path d="M4 17h4" />
      <path d="M12 17h8" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  );
}

/**
 * Compact desktop top-toolbar button that opens the Local Automation settings
 * tab in 1 click. Returns null outside the PC App (when no localAutomation
 * bridge is present) so plain web and mobile toolbars remain untouched.
 */
export function LocalAutomationToolbarButton({
  className = 'btn desktop-local-automation-btn',
  testId = 'desktop-local-automation-btn',
  size = 16,
  onClick,
}: {
  className?: string;
  testId?: string;
  size?: number;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  if (!getPcAppBridge()?.localAutomation) return null;
  const label = t('local_automation.toolbar_title');
  return (
    <button
      type="button"
      class={className}
      data-testid={testId}
      onClick={onClick}
      title={label}
      aria-label={label}
    >
      <LocalAutomationGlyphIcon size={size} />
    </button>
  );
}
