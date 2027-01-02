import type { ComponentChildren } from 'preact';

export interface MasDisclosureProps {
  id: string;
  open: boolean;
  onToggle: () => void;
  title: string;
  summary?: string;
  badge?: string;
  badgeTone?: 'ok' | 'neutral';
  tone?: 'default' | 'recommended';
  testId?: string;
  bodyTestId?: string;
  children: ComponentChildren;
}

export function MasDisclosure({
  id,
  open,
  onToggle,
  title,
  summary,
  badge,
  badgeTone = 'neutral',
  tone = 'default',
  testId,
  bodyTestId,
  children,
}: MasDisclosureProps) {
  const panelId = `${id}-panel`;
  return (
    <div class={`mas-disclosure${tone === 'recommended' ? ' is-recommended' : ''}${open ? ' is-open' : ''}`}>
      <button
        type="button"
        id={id}
        class="mas-disclosure-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        data-testid={testId}
        onClick={onToggle}
      >
        <div class="mas-disclosure-head-text">
          <span class="mas-disclosure-title">{title}</span>
          {summary && <span class="mas-disclosure-summary">{summary}</span>}
        </div>
        <div class="mas-disclosure-trailing">
          {badge && (
            <span class={`mas-badge${badgeTone === 'ok' ? ' is-ok' : ''}`}>{badge}</span>
          )}
          <span class={`mas-disclosure-chevron${open ? ' is-open' : ''}`} aria-hidden="true">▾</span>
        </div>
      </button>
      {open && (
        <div id={panelId} class="mas-disclosure-body" data-testid={bodyTestId}>
          {children}
        </div>
      )}
    </div>
  );
}
