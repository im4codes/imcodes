/** @vitest-environment jsdom */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { OpenSpecAutoStopConfirmDialog } from '../../src/components/OpenSpecAutoStopConfirmDialog.js';

describe('OpenSpecAutoStopConfirmDialog', () => {
  afterEach(() => {
    cleanup();
  });

  it('closes on Escape and stops keydown propagation without leaking to parent handlers', () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    const parentKeyDown = vi.fn();

    render(
      <div onKeyDown={parentKeyDown}>
        <OpenSpecAutoStopConfirmDialog
          open={true}
          message="Stop auto-deliver?"
          cancelLabel="Cancel"
          confirmLabel="Confirm"
          onClose={onClose}
          onConfirm={onConfirm}
        />
      </div>,
    );

    const dialog = screen.getByTestId('openspec-auto-stop-confirm-dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(parentKeyDown).not.toHaveBeenCalled();
  });

  it('triggers cancel, backdrop close, and confirm callbacks appropriately', () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();

    render(
      <OpenSpecAutoStopConfirmDialog
        open={true}
        message="Stop auto-deliver?"
        cancelLabel="Cancel"
        confirmLabel="Confirm"
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );

    fireEvent.click(screen.getByTestId('openspec-auto-stop-confirm-dialog'));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('openspec-auto-stop-cancel'));
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTestId('openspec-auto-stop-confirm'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
