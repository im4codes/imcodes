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
      <path d="M10 11H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3a1 1 0 0 1 1 1v7a4 4 0 0 1-4 4" />
      <path d="M20 11h-4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3a1 1 0 0 1 1 1v7a4 4 0 0 1-4 4" />
    </svg>
  );
}

export type VoiceMicVisualMode = 'overlay' | 'inline' | 'active';

/**
 * 3-state microphone icon shared across mobile embedded and desktop toolbar voice triggers:
 * - `overlay`: standard mic (opens modal VoiceOverlay)
 * - `inline`: mic + text-cursor beam (`I`) or auto-dictate `A`
 * - `active`: live waveform bars (inline dictation currently recording)
 * When `autoDictate` is true, renders a crisp `A` indicator in all 3 modes.
 */
export function VoiceMicIcon({
  mode,
  size = 15,
  class: className,
  autoDictate = false,
}: ActionIconProps & { mode: VoiceMicVisualMode; autoDictate?: boolean }) {
  const baseProps = baseActionIconProps(size, className);
  const autoSuperscriptGlyph = autoDictate ? (
    <g class="voice-mic-auto-glyph" data-voice-auto="true">
      <path d="M16.8 9L19.4 2L22 9" stroke-width="1.85" />
      <line x1="17.6" y1="6.7" x2="21.2" y2="6.7" stroke-width="1.7" />
    </g>
  ) : null;

  if (mode === 'active') {
    return (
      <svg {...baseProps} data-voice-icon="active">
        <rect x="4" y="8" width="2.4" height="8" rx="1.2" fill="currentColor" stroke="none" />
        <rect x="10.8" y="4" width="2.4" height="16" rx="1.2" fill="currentColor" stroke="none" />
        <rect
          x="17.6"
          y={autoDictate ? '10.8' : '7'}
          width="2.4"
          height={autoDictate ? '7.2' : '10'}
          rx="1.2"
          fill="currentColor"
          stroke="none"
        />
        {autoSuperscriptGlyph}
      </svg>
    );
  }
  if (mode === 'inline') {
    return (
      <svg {...baseProps} data-voice-icon="inline">
        <rect x="4" y="3" width="5" height="9" rx="2.5" />
        <path d="M2 10v1a4.5 4.5 0 0 0 9 0v-1" />
        <line x1="6.5" y1="15.5" x2="6.5" y2="20" />
        <line x1="4" y1="20" x2="9" y2="20" />
        {autoDictate ? (
          <g class="voice-mic-auto-glyph" data-voice-auto="true">
            <path d="M14.2 19L17.6 6L21 19" stroke-width="2" />
            <line x1="15.3" y1="14.8" x2="19.9" y2="14.8" stroke-width="1.9" />
          </g>
        ) : (
          <>
            <line x1="17" y1="4" x2="17" y2="20" />
            <line x1="14.75" y1="4" x2="19.25" y2="4" />
            <line x1="14.75" y1="20" x2="19.25" y2="20" />
          </>
        )}
      </svg>
    );
  }
  return (
    <svg {...baseProps} data-voice-icon="overlay">
      <rect x="9" y="2" width="6" height="11" rx="3" />
      <path d="M5 10v1a7 7 0 0 0 14 0v-1" />
      <line x1="12" y1="18" x2="12" y2="22" />
      <line x1="8" y1="22" x2="16" y2="22" />
      {autoSuperscriptGlyph}
    </svg>
  );
}
