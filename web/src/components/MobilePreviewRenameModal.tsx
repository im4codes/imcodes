import { useEffect, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';

export interface MobilePreviewRenameModalProps {
  open: boolean;
  value: string;
  saving?: boolean;
  onInput: (nextValue: string) => void;
  onSubmit: (nextValue: string) => void;
  onCancel: () => void;
}

export function MobilePreviewRenameModal({
  open,
  value,
  saving,
  onInput,
  onSubmit,
  onCancel,
}: MobilePreviewRenameModalProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    try {
      const dotIdx = el.value.lastIndexOf('.');
      el.setSelectionRange(0, dotIdx > 0 ? dotIdx : el.value.length);
    } catch {
      // Ignore selection failures on unsupported input types.
    }
  }, [open]);

  if (!open) return null;

  return (
    <div
      class="cloud-docs-modal-backdrop mobile-preview-rename-backdrop"
      data-testid="mobile-preview-rename-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('cloud_docs.actions.rename', 'Rename')}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <form
        class="mobile-preview-rename-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (saving || !value.trim()) return;
          onSubmit(value);
        }}
      >
        <div class="mobile-preview-rename-title">
          {t('cloud_docs.actions.rename', 'Rename')}
        </div>
        <input
          ref={inputRef}
          type="text"
          class="cloud-docs-input mobile-preview-rename-input"
          data-testid="mobile-preview-rename-input"
          aria-label={t('cloud_docs.preview.rename_aria', 'Document title')}
          value={value}
          onInput={(e) => onInput((e.currentTarget as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onCancel();
            }
          }}
        />
        <div class="mobile-preview-rename-actions">
          <button
            type="button"
            class="cloud-docs-btn"
            data-testid="mobile-preview-rename-cancel"
            onClick={onCancel}
          >
            {t('common.cancel', 'Cancel')}
          </button>
          <button
            type="submit"
            class="cloud-docs-btn is-primary"
            data-testid="mobile-preview-rename-save"
            disabled={saving || !value.trim()}
          >
            {t('common.save', 'Save')}
          </button>
        </div>
      </form>
    </div>
  );
}
