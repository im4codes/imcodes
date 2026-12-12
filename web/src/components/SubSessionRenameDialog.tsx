import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import { isImeComposingKeyEvent } from '../ime-keyboard.js';

export const SUBSESSION_RENAME_DIALOG_Z_INDEX = 20010;

export interface SubSessionRenameDialogProps {
  targetId: string;
  initialLabel: string | null;
  exists?: boolean;
  onSubmit: (id: string, label: string | null) => void;
  onClose: () => void;
}

/**
 * Shared in-app modal dialog for renaming a sub-session across all desktop/mobile
 * and Electron/WKWebView surfaces without relying on `window.prompt()`.
 */
export function SubSessionRenameDialog({
  targetId,
  initialLabel,
  exists = true,
  onSubmit,
  onClose,
}: SubSessionRenameDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initialLabel ?? '');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!exists) onClose();
  }, [exists, onClose]);

  useEffect(() => {
    if (!exists) return;
    setDraft(initialLabel ?? '');
    inputRef.current?.focus();
    inputRef.current?.select();
    // Only reset draft & focus/select when switching target sub-session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetId, exists]);

  const handleSubmit = useCallback((event?: JSX.TargetedEvent<HTMLFormElement, Event>) => {
    event?.preventDefault();
    if (!exists) {
      onClose();
      return;
    }
    onSubmit(targetId, draft.trim() || null);
    onClose();
  }, [draft, exists, onClose, onSubmit, targetId]);

  if (!exists || typeof document === 'undefined') return null;

  return createPortal(
    <div
      class="ask-dialog-overlay"
      data-testid="subsession-rename-overlay"
      style={{ zIndex: SUBSESSION_RENAME_DIALOG_Z_INDEX }}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <form
        class="ask-dialog"
        data-testid="subsession-rename-dialog"
        style={{ maxWidth: 400 }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="subsession-rename-dialog-title"
        onSubmit={handleSubmit}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (isImeComposingKeyEvent(event)) {
            if (event.key === 'Enter') event.preventDefault();
            return;
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          }
        }}
      >
        <div id="subsession-rename-dialog-title" class="ask-question" style={{ fontWeight: 600 }}>
          {t('session.rename_plain')}
        </div>
        <input
          ref={inputRef}
          type="text"
          class="ask-custom-input"
          data-testid="subsession-rename-input"
          aria-label={t('session.rename_plain')}
          value={draft}
          onInput={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (isImeComposingKeyEvent(event)) {
              if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
              }
              return;
            }
            if (event.key === 'Enter') {
              event.preventDefault();
              event.stopPropagation();
              handleSubmit();
            }
          }}
        />
        <div class="ask-actions">
          <button
            type="button"
            class="ask-btn-cancel"
            data-testid="subsession-rename-cancel"
            onClick={onClose}
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            class="ask-btn-submit"
            data-testid="subsession-rename-submit"
          >
            {t('common.save')}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
