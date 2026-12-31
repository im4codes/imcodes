export interface PersonalAssistantIconProps {
  size?: number;
  className?: string;
}

/**
 * Unified minimalist executive secretary / personal assistant icon:
 * sleek hair bun, headset ear-mic arc, and tailored V-collar blazer.
 */
export function PersonalAssistantIcon({ size = 16, className }: PersonalAssistantIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={className}
      aria-hidden="true"
    >
      <circle cx="12" cy="4.2" r="2" fill="currentColor" stroke="none" />
      <circle cx="12" cy="9.2" r="3.4" />
      <path d="M8.1 9.2a3.9 3.9 0 0 1 7.8 0" />
      <path d="M15.9 9.4v1.4a2.2 2.2 0 0 1-2.2 2.2h-1.1" />
      <path d="M5.5 20.5c0-3.2 2.9-5.6 6.5-5.6s6.5 2.4 6.5 5.6" />
      <path d="M9.6 15.2 12 18.7l2.4-3.5" />
    </svg>
  );
}

export interface PersonalAssistantButtonProps {
  variant: 'mobile-header' | 'desktop-rail';
  title: string;
  testId?: string;
  active?: boolean;
  onClick: () => void;
}

export function PersonalAssistantButton({
  variant,
  title,
  testId,
  active = false,
  onClick,
}: PersonalAssistantButtonProps) {
  const cls = variant === 'mobile-header'
    ? `mobile-sidebar-hdr-btn personal-assistant-btn is-mobile-header${active ? ' active' : ''}`
    : `server-icon personal-assistant-btn is-desktop-rail${active ? ' active' : ''}`;
  const iconSize = variant === 'mobile-header' ? 16 : 18;
  return (
    <button
      type="button"
      class={cls}
      data-testid={testId}
      title={title}
      aria-label={title}
      aria-pressed={active}
      onClick={onClick}
    >
      <PersonalAssistantIcon size={iconSize} />
    </button>
  );
}
