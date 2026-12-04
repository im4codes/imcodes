import { useTranslation } from 'react-i18next';

interface Props {
  count: number;
  open: boolean;
  containsActive: boolean;
  compact?: boolean;
  onToggle: () => void;
}

export function FoldedServerToggle({ count, open, containsActive, compact, onToggle }: Props) {
  const { t } = useTranslation();
  if (count === 0) return null;
  const active = !open && containsActive;
  const label = t(active ? 'server.folded_active' : 'server.folded_toggle', { count });
  return (
    <button
      type="button"
      class={`server-folded-toggle ${compact ? 'server-icon server-icon-folded-toggle' : 'server-folded-toggle-wide'}${active ? ' server-folded-toggle-active' : ''}`}
      aria-expanded={open}
      title={label}
      aria-label={label}
      onClick={onToggle}
    >
      <span class="server-folded-chevron" aria-hidden="true" />
      {!compact && <span>{t('server.folded_section')}</span>}
      <span class="server-folded-count" aria-hidden="true">{count}</span>
    </button>
  );
}
