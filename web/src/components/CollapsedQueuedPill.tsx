import { useTranslation } from 'react-i18next';
import {
  summarizeCollapsedQueuePill,
  type QueuePillEntryLike,
} from '../lib/queued-pill-label.js';

export interface CollapsedQueuedPillProps {
  entries: readonly QueuePillEntryLike[];
  title: string;
  onExpand: () => void;
}

/**
 * Compact collapsed queue pill above the composer that distinguishes live
 * queued sends from terminal failed entries.
 */
export function CollapsedQueuedPill({ entries, title, onExpand }: CollapsedQueuedPillProps) {
  const { t } = useTranslation();
  const pill = summarizeCollapsedQueuePill(entries);
  const pillClass = pill.variant === 'queued'
    ? 'controls-queued-pill'
    : `controls-queued-pill controls-queued-pill--${pill.variant}`;
  return (
    <button
      type="button"
      class={pillClass}
      onClick={onExpand}
      aria-live="polite"
      title={title}
    >
      {t(pill.labelKey, pill.labelParams)}
    </button>
  );
}
