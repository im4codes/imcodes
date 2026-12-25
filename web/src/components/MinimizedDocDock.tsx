/**
 * MinimizedDocDock — right-edge vertical dock for minimized document previews
 * (Cloud Docs and file previews). Supports one or multiple minimized entries
 * stacked vertically with restore and individual close controls.
 */
import { useTranslation } from 'react-i18next';
import { CloudDocsGlyphIcon } from './CloudDocsGlyphIcon.js';

export interface MinimizedDocDockItem {
  key: string;
  kind: 'cloud_doc' | 'file';
  title: string;
  fullLabel?: string;
  onRestore: () => void;
  onClose: () => void;
}

export interface MinimizedDocDockProps {
  items: MinimizedDocDockItem[];
  zIndex?: number;
}

function FilePreviewDockIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7l-5-5Z"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
      <path
        d="M14 2v5h5M9 13h6M9 17h4"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

export function MinimizedDocDock({ items, zIndex }: MinimizedDocDockProps) {
  const { t } = useTranslation();
  if (items.length === 0) return null;

  return (
    <div
      class="minimized-doc-dock"
      data-testid="minimized-doc-dock"
      role="region"
      aria-label={t('docDock.aria_label')}
      style={zIndex !== undefined ? { zIndex } : undefined}
    >
      {items.map((item) => {
        const tooltip = item.fullLabel || item.title;
        return (
          <div
            key={item.key}
            class={`minimized-doc-dock-item is-${item.kind}`}
            data-testid={`minimized-doc-dock-item-${item.key}`}
          >
            <button
              type="button"
              class="minimized-doc-dock-restore"
              data-testid={`minimized-doc-dock-restore-${item.key}`}
              title={tooltip}
              aria-label={t('docDock.restore_doc', { title: item.title })}
              onClick={item.onRestore}
            >
              <span class="minimized-doc-dock-icon" aria-hidden="true">
                {item.kind === 'cloud_doc' ? <CloudDocsGlyphIcon size={13} /> : <FilePreviewDockIcon />}
              </span>
              <span class="minimized-doc-dock-label">{item.title}</span>
            </button>
            <button
              type="button"
              class="minimized-doc-dock-close"
              data-testid={`minimized-doc-dock-close-${item.key}`}
              title={t('docDock.close_doc', { title: item.title })}
              aria-label={t('docDock.close_doc', { title: item.title })}
              onClick={(e) => {
                e.stopPropagation();
                item.onClose();
              }}
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
