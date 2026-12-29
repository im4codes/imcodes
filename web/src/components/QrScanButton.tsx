import type { JSX } from 'preact';

export interface QrScanGlyphIconProps {
  size?: number;
}

/** Shared QR viewfinder SVG icon used by sidebar and mobile menu scan buttons. */
export function QrScanGlyphIcon({ size = 15 }: QrScanGlyphIconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ display: 'block' }}
      aria-hidden="true"
    >
      <path d="M4 8V5a1 1 0 0 1 1-1h3" />
      <path d="M16 4h3a1 1 0 0 1 1 1v3" />
      <path d="M20 16v3a1 1 0 0 1-1 1h-3" />
      <path d="M8 20H5a1 1 0 0 1-1-1v-3" />
      <path d="M4 12h16" />
    </svg>
  );
}

export interface SidebarQrScanButtonProps {
  className?: string;
  testId?: string;
  size?: number;
  active?: boolean;
  title: string;
  onClick: () => void;
  style?: JSX.CSSProperties;
}

/** Compact icon-only button for launching the QR scanner from sidebar headers. */
export function SidebarQrScanButton({
  className,
  testId,
  size = 15,
  active,
  title,
  onClick,
  style,
}: SidebarQrScanButtonProps) {
  return (
    <button
      type="button"
      class={className}
      data-testid={testId}
      aria-label={title}
      title={title}
      {...(typeof active === 'boolean' ? { 'aria-pressed': active } : {})}
      style={style}
      onClick={onClick}
    >
      <QrScanGlyphIcon size={size} />
    </button>
  );
}
