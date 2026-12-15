interface Props {
  open: boolean;
  message: string;
  cancelLabel: string;
  confirmLabel: string;
  onClose: () => void;
  onConfirm: () => void;
}

/** Confirmation modal for stopping OpenSpec auto-deliver; closes on backdrop click or Escape. */
export function OpenSpecAutoStopConfirmDialog({
  open,
  message,
  cancelLabel,
  confirmLabel,
  onClose,
  onConfirm,
}: Props) {
  if (!open) return null;
  return (
    <div
      class="dialog-overlay"
      role="dialog"
      aria-modal="true"
      data-testid="openspec-auto-stop-confirm-dialog"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div class="dialog" style={{ maxWidth: '420px' }} onClick={(e) => e.stopPropagation()}>
        <div class="dialog-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ fontSize: '14px', color: 'var(--light-text, #e2e8f0)', lineHeight: 1.5 }}>{message}</div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
            <button
              type="button"
              class="btn btn-secondary"
              data-testid="openspec-auto-stop-cancel"
              onClick={onClose}
            >{cancelLabel}</button>
            <button
              type="button"
              class="btn btn-danger"
              data-testid="openspec-auto-stop-confirm"
              autoFocus
              onClick={onConfirm}
            >{confirmLabel}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
