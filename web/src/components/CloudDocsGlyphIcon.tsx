/** Toolbar document glyph, kept independent of the lazy workspace. */
export function CloudDocsGlyphIcon({ size = 18, className }: { size?: number; className?: string }) {
  return (
    <svg
      class={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <path
        d="M5.5 3.5h7.25L16.5 7.25V19a1.5 1.5 0 0 1-1.5 1.5H5.5A1.5 1.5 0 0 1 4 19V5a1.5 1.5 0 0 1 1.5-1.5Z"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linejoin="round"
      />
      <path d="M12.5 3.75v3.5h3.5" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
      <path d="M7.25 11.5h6M7.25 14.5h6M7.25 17.5h4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      <path
        d="M15.7 9.8h4.2a2.1 2.1 0 0 0 .25-4.18 2.85 2.85 0 0 0-5.4-.52A2.35 2.35 0 0 0 15.7 9.8Z"
        fill="#38bdf8"
        stroke="#0f172a"
        stroke-width="1.2"
        stroke-linejoin="round"
      />
    </svg>
  );
}
