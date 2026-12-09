export interface ActionIconProps {
  size?: number;
  class?: string;
}

const DEFAULT_ACTION_ICON_SIZE = 13;

function baseActionIconProps(size = DEFAULT_ACTION_ICON_SIZE, className?: string) {
  return {
    ...(className ? { class: className } : {}),
    viewBox: '0 0 24 24',
    width: String(size),
    height: String(size),
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.9',
    'stroke-linecap': 'round' as const,
    'stroke-linejoin': 'round' as const,
    'aria-hidden': 'true' as const,
  };
}

/** Unified two-sheet copy icon reused across chat selection and FileBrowser actions. */
export function CopyIcon({ size = DEFAULT_ACTION_ICON_SIZE, class: className }: ActionIconProps) {
  return (
    <svg {...baseActionIconProps(size, className)}>
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

/** Unified checkmark icon shown briefly after copying. */
export function CopiedIcon({ size = DEFAULT_ACTION_ICON_SIZE, class: className }: ActionIconProps) {
  return (
    <svg {...baseActionIconProps(size, className)}>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

/** Unified double-quote icon reused across ChatView and FileBrowser path quoting. */
export function QuoteIcon({ size = DEFAULT_ACTION_ICON_SIZE, class: className }: ActionIconProps) {
  return (
    <svg {...baseActionIconProps(size, className)}>
      <path d="M9 17H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h4v8" />
      <path d="M21 17h-4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h4v8" />
    </svg>
  );
}
