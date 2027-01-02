/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, act } from '@testing-library/preact';

const { voiceApi } = vi.hoisted(() => ({
  voiceApi: {
    partialHandler: null as ((partial: string) => void) | null,
    listeningHandler: null as ((listening: boolean) => void) | null,
    errorHandler: null as ((error: string) => void) | null,
    startListening: vi.fn(),
    stopListening: vi.fn(),
    onAudioLevel: vi.fn(),
    needsPointerDownGesturePrime: vi.fn(() => false),
    primeVoiceGesture: vi.fn(() => false),
    cancelVoiceGesturePrime: vi.fn(),
    activeService: null as { kind: string; label?: string } | null,
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.error ? `${key}:${String(opts.error)}` : key,
  }),
}));

vi.mock('../../src/components/VoiceInput.js', () => ({
  onAudioLevel: (...args: unknown[]) => voiceApi.onAudioLevel(...args),
  startListening: (...args: unknown[]) => voiceApi.startListening(...args),
  stopListening: (...args: unknown[]) => voiceApi.stopListening(...args),
  needsPointerDownGesturePrime: () => voiceApi.needsPointerDownGesturePrime(),
  primeVoiceGesture: (...args: unknown[]) => voiceApi.primeVoiceGesture(...args),
  cancelVoiceGesturePrime: () => voiceApi.cancelVoiceGesturePrime(),
  getActiveVoiceService: () => voiceApi.activeService,
}));

vi.mock('../../src/screen-awake.js', () => ({
  holdScreenAwake: () => () => {},
}));

import { VoiceOverlay } from '../../src/components/VoiceOverlay.js';
import {
  readVoiceDictationDraft,
  readVoiceDictationRecoveryDraft,
  voiceDictationDraftKey,
  writeVoiceDictationDraft,
  writeVoiceDictationRecoveryDraft,
} from '../../src/voice-dictation-draft.js';
import { readVoiceNotepadDraft, writeVoiceNotepadDraft } from '../../src/voice-notepad.js';

function getTextarea(): HTMLTextAreaElement {
  return document.querySelector('.voice-overlay-text') as HTMLTextAreaElement;
}

function getSendButton(): HTMLButtonElement {
  return document.querySelector('.voice-overlay-send') as HTMLButtonElement;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  voiceApi.partialHandler = null;
  voiceApi.listeningHandler = null;
  voiceApi.errorHandler = null;
  voiceApi.startListening.mockReset().mockImplementation(async (
    handler: (partial: string) => void,
    onListeningChange?: (listening: boolean) => void,
    onError?: (error: string) => void,
  ) => {
    voiceApi.partialHandler = handler;
    voiceApi.listeningHandler = onListeningChange ?? null;
    voiceApi.errorHandler = onError ?? null;
    onListeningChange?.(true);
    return true;
  });
  voiceApi.stopListening.mockReset().mockImplementation(async () => {
    voiceApi.listeningHandler?.(false);
  });
  voiceApi.onAudioLevel.mockReset();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
});

describe('VoiceOverlay send feedback, stop-drain resilience, and crash-safe dictation drafts', () => {
  it('shows inline rejection alert with exact reason, clears on edit/upload resolve, and allows retry', async () => {
    const onClearSendWarning = vi.fn();
    const onClose = vi.fn();
    let reject = true;
    let lastWarning: string | null = null;
    const onSend = vi.fn(() => {
      if (reject) {
        lastWarning = 'upload.uploading';
        return 'rejected' as const;
      }
      lastWarning = null;
      return 'accepted' as const;
    });

    const { rerender } = render(
      <VoiceOverlay
        open
        initialText="hello world"
        draftScope="srv-1:sess-a"
        sendBlockedReason="upload.uploading"
        getLastSendWarning={() => lastWarning}
        onClearSendWarning={onClearSendWarning}
        onSend={onSend}
        onClose={onClose}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);

    // Subtle upload-wait hint is shown even before tapping Send.
    expect(screen.getByTestId('voice-overlay-send-hint').textContent).toContain('upload.uploading');

    await act(async () => {
      fireEvent.click(getSendButton());
      await Promise.resolve();
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('voice-overlay-send-alert').textContent).toContain('upload.uploading');

    // Upload finishes while overlay is open -> stale upload alert clears automatically.
    rerender(
      <VoiceOverlay
        open
        initialText="hello world"
        draftScope="srv-1:sess-a"
        sendBlockedReason={null}
        onClearSendWarning={onClearSendWarning}
        onSend={onSend}
        onClose={onClose}
      />,
    );
    expect(screen.queryByTestId('voice-overlay-send-alert')).toBeNull();
    expect(onClearSendWarning).toHaveBeenCalled();

    // Retry succeeds immediately once blocker is gone.
    reject = false;
    await act(async () => {
      fireEvent.click(getSendButton());
      await Promise.resolve();
    });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('falls back to localized generic alert when onSend rejects without a reason', async () => {
    const onSend = vi.fn(() => 'rejected' as const);
    render(
      <VoiceOverlay
        open
        initialText="draft text"
        draftScope="srv-1:sess-generic"
        onSend={onSend}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);

    await act(async () => {
      fireEvent.click(getSendButton());
      await Promise.resolve();
    });
    expect(screen.getByTestId('voice-overlay-send-alert').textContent).toContain('voice.send_failed_generic');

    // Editing text clears the stale rejection banner.
    const ta = getTextarea();
    ta.value = 'draft text edited';
    fireEvent.input(ta);
    expect(screen.queryByTestId('voice-overlay-send-alert')).toBeNull();
  });

  it('calls onPendingClose and keeps crash-safe draft when onSend returns pending', async () => {
    const onClose = vi.fn();
    const onPendingClose = vi.fn();
    const onSend = vi.fn(() => 'pending' as const);

    render(
      <VoiceOverlay
        open
        initialText=""
        draftScope="srv-1:sess-pending"
        onSend={onSend}
        onPendingClose={onPendingClose}
        onClose={onClose}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    act(() => {
      voiceApi.partialHandler?.('combo confirmation text');
    });

    await act(async () => {
      fireEvent.click(getSendButton());
      await Promise.resolve();
    });
    expect(onPendingClose).toHaveBeenCalledWith('combo confirmation text');
    expect(onClose).not.toHaveBeenCalled();
    expect(readVoiceDictationDraft('srv-1:sess-pending')?.text).toBe('combo confirmation text');
  });

  it('still sends valid transcript when commitAndStop fails with a non-fatal stop error', async () => {
    voiceApi.stopListening.mockRejectedValueOnce(new Error('native stop raced'));
    const onClose = vi.fn();
    const onSend = vi.fn(() => 'accepted' as const);

    render(
      <VoiceOverlay
        open
        initialText=""
        draftScope="srv-1:sess-stop-err"
        onSend={onSend}
        onClose={onClose}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    act(() => {
      voiceApi.partialHandler?.('spoken before stop error');
    });

    await act(async () => {
      fireEvent.click(getSendButton());
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe('spoken before stop error');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(readVoiceDictationDraft('srv-1:sess-stop-err')).toBeNull();
  });

  it('persists regular dictation across reload, clears on accepted send or intentional dismiss-to-composer, and keeps incognito & notepad isolated', async () => {
    const scope = 'srv-1:sess-draft';
    const onDismissWithDraft = vi.fn(() => true);
    const { unmount } = render(
      <VoiceOverlay
        open
        initialText=""
        draftScope={scope}
        onSend={() => 'accepted'}
        onDismissWithDraft={onDismissWithDraft}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    act(() => {
      voiceApi.partialHandler?.('unsent words before crash');
    });
    // Flush via pagehide simulating WKWebView termination.
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(readVoiceDictationDraft(scope)?.text).toBe('unsent words before crash');

    // Unmounting without normal close must preserve the crash draft.
    unmount();
    expect(readVoiceDictationDraft(scope)?.text).toBe('unsent words before crash');

    // Reopening with empty initialText recovers the spoken text.
    const onClose = vi.fn();
    render(
      <VoiceOverlay
        open
        initialText=""
        draftScope={scope}
        onSend={() => 'accepted'}
        onDismissWithDraft={onDismissWithDraft}
        onClose={onClose}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    expect(getTextarea().value).toBe('unsent words before crash');

    // Intentional close hands unsent text back to composer and clears crash draft.
    fireEvent.click(screen.getByLabelText('common.close'));
    expect(onDismissWithDraft).toHaveBeenCalledWith('unsent words before crash');
    expect(readVoiceDictationDraft(scope)).toBeNull();

    // Incognito (null draftScope) never writes to localStorage.
    cleanup();
    render(
      <VoiceOverlay
        open
        initialText=""
        draftScope={null}
        onSend={() => 'accepted'}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    act(() => {
      voiceApi.partialHandler?.('incognito speech');
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(localStorage.length).toBe(0);

    // Distinct from notepad draft key.
    cleanup();
    writeVoiceNotepadDraft({
      version: 1,
      scope,
      text: 'meeting notes',
      segments: [],
      startedAt: 100,
      updatedAt: Date.now(),
    });
    writeVoiceDictationDraft({ scope, text: 'quick note', source: 'overlay' });
    expect(readVoiceNotepadDraft(scope)?.text).toBe('meeting notes');
    expect(readVoiceDictationDraft(scope)?.text).toBe('quick note');
  });

  it('pins dictation scope on open so switching draftScope mid-session never leaks text', async () => {
    const { rerender } = render(
      <VoiceOverlay
        open
        initialText=""
        draftScope="srv-1:origin"
        onSend={() => 'accepted'}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    act(() => {
      voiceApi.partialHandler?.('origin words');
    });
    rerender(
      <VoiceOverlay
        open
        initialText=""
        draftScope="srv-1:other"
        onSend={() => 'accepted'}
        onClose={vi.fn()}
      />,
    );
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(readVoiceDictationDraft('srv-1:origin')?.text).toBe('origin words');
    expect(readVoiceDictationDraft('srv-1:other')).toBeNull();
  });

  it('auto-recovers dictation appended over an existing draft baseline on reload and hands it back on close', async () => {
    const scope = 'srv-1:append-base';
    const onDismissWithDraft = vi.fn(() => true);
    const { unmount } = render(
      <VoiceOverlay
        open
        initialText="old draft"
        draftScope={scope}
        onSend={() => 'accepted'}
        onDismissWithDraft={onDismissWithDraft}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    act(() => {
      voiceApi.partialHandler?.('appended words');
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(readVoiceDictationDraft(scope)).toMatchObject({
      text: 'old draft appended words',
      baseText: 'old draft',
    });
    unmount();

    // Reload left pre-dictation baseline in composer; opening overlay must auto-recover full text.
    render(
      <VoiceOverlay
        open
        initialText="old draft"
        draftScope={scope}
        onSend={() => 'accepted'}
        onDismissWithDraft={onDismissWithDraft}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    expect(getTextarea().value).toBe('old draft appended words');

    fireEvent.click(screen.getByLabelText('common.close'));
    expect(onDismissWithDraft).toHaveBeenCalledWith('old draft appended words');
    expect(readVoiceDictationDraft(scope)).toBeNull();
  });

  it('offers recovery without losing the saved dictation across editing, sending, or hold-to-talk handoff', async () => {
    const scope = 'srv-1:conflict-base';
    writeVoiceDictationDraft({
      scope,
      text: 'old draft appended words',
      baseText: 'old draft',
      source: 'overlay',
    });
    const onDismissWithDraft = vi.fn(() => true);
    const onSend = vi.fn(() => 'accepted' as const);
    const { unmount } = render(
      <VoiceOverlay
        open
        initialText="newer unrelated draft"
        draftScope={scope}
        onSend={onSend}
        onDismissWithDraft={onDismissWithDraft}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    expect(getTextarea().value).toBe('newer unrelated draft');
    expect(screen.getByTestId('voice-dictation-recovery')).toBeTruthy();

    // Editing the current independent draft must keep the recovery banner and saved dictation intact.
    const ta = getTextarea();
    ta.value = 'newer unrelated draft edited';
    fireEvent.input(ta);
    expect(screen.getByTestId('voice-dictation-recovery')).toBeTruthy();
    expect(readVoiceDictationDraft(scope)?.text).toBe('newer unrelated draft edited');
    expect(readVoiceDictationRecoveryDraft(scope)?.text).toBe('old draft appended words');

    // Sending the current independent draft clears only the active slot and preserves the recovery draft.
    await act(async () => {
      fireEvent.click(getSendButton());
      await Promise.resolve();
    });
    expect(onSend).toHaveBeenCalledWith('newer unrelated draft edited');
    expect(readVoiceDictationDraft(scope)).toBeNull();
    expect(readVoiceDictationRecoveryDraft(scope)?.text).toBe('old draft appended words');
    unmount();

    // Hold-to-talk handoff of another dictation also preserves the unresolved recovery draft.
    const handoffView = render(
      <VoiceOverlay
        open
        initialText="hold prefix new speech"
        initialDraftBaseText="hold prefix"
        autoStartListening={false}
        draftScope={scope}
        onSend={onSend}
        onDismissWithDraft={onDismissWithDraft}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.getByTestId('voice-dictation-recovery')).toBeTruthy();
    expect(readVoiceDictationDraft(scope)?.text).toBe('hold prefix new speech');
    expect(readVoiceDictationRecoveryDraft(scope)?.text).toBe('old draft appended words');
    handoffView.unmount();

    // Opening with a third distinct text while active holds 'hold prefix new speech' and
    // recovery holds 'old draft appended words' must refuse to overwrite the undisplayed active draft
    // across Restore, manual editing, Close, and Send.
    const blockedView = render(
      <VoiceOverlay
        open
        initialText="another draft"
        draftScope={scope}
        onSend={onSend}
        onDismissWithDraft={onDismissWithDraft}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    fireEvent.click(screen.getByTestId('voice-dictation-restore-btn'));
    expect(getTextarea().value).toBe('another draft');
    expect(readVoiceDictationDraft(scope)?.text).toBe('hold prefix new speech');
    expect(readVoiceDictationRecoveryDraft(scope)?.text).toBe('old draft appended words');

    // Editing the third draft must NOT overwrite either persisted backup.
    const blockedTa = getTextarea();
    blockedTa.value = 'another draft edited';
    fireEvent.input(blockedTa);
    expect(readVoiceDictationDraft(scope)?.text).toBe('hold prefix new speech');
    expect(readVoiceDictationRecoveryDraft(scope)?.text).toBe('old draft appended words');

    // Closing the third draft must NOT delete either persisted backup.
    fireEvent.click(screen.getByLabelText('common.close'));
    expect(readVoiceDictationDraft(scope)?.text).toBe('hold prefix new speech');
    expect(readVoiceDictationRecoveryDraft(scope)?.text).toBe('old draft appended words');
    blockedView.unmount();

    // Sending the third draft must NOT delete either persisted backup.
    const blockedSendView = render(
      <VoiceOverlay
        open
        initialText="another draft edited"
        draftScope={scope}
        onSend={onSend}
        onDismissWithDraft={onDismissWithDraft}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    await act(async () => {
      fireEvent.click(getSendButton());
      await Promise.resolve();
    });
    expect(readVoiceDictationDraft(scope)?.text).toBe('hold prefix new speech');
    expect(readVoiceDictationRecoveryDraft(scope)?.text).toBe('old draft appended words');
    blockedSendView.unmount();

    // Opening with the matching active draft swaps the two drafts atomically and rebases active.baseText.
    const swapView = render(
      <VoiceOverlay
        open
        initialText="hold prefix new speech"
        draftScope={scope}
        onSend={onSend}
        onDismissWithDraft={onDismissWithDraft}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    fireEvent.click(screen.getByTestId('voice-dictation-restore-btn'));
    expect(getTextarea().value).toBe('old draft appended words');
    expect(readVoiceDictationDraft(scope)).toMatchObject({
      text: 'old draft appended words',
      baseText: 'hold prefix new speech',
    });
    expect(readVoiceDictationRecoveryDraft(scope)?.text).toBe('hold prefix new speech');
    expect(screen.getByTestId('voice-dictation-recovery')).toBeTruthy();

    // Simulate a page reload where sessionStorage still holds 'hold prefix new speech':
    // active matches that baseline so it re-selects automatically, and a second
    // Restore cleanly swaps back without losing either draft.
    swapView.unmount();
    render(
      <VoiceOverlay
        open
        initialText="hold prefix new speech"
        draftScope={scope}
        onSend={onSend}
        onDismissWithDraft={onDismissWithDraft}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    expect(getTextarea().value).toBe('old draft appended words');
    expect(screen.getByTestId('voice-dictation-recovery')).toBeTruthy();

    fireEvent.click(screen.getByTestId('voice-dictation-restore-btn'));
    expect(getTextarea().value).toBe('hold prefix new speech');
    expect(readVoiceDictationDraft(scope)?.text).toBe('hold prefix new speech');
    expect(readVoiceDictationRecoveryDraft(scope)?.text).toBe('old draft appended words');

    // Clicking Discard removes only the swapped-out draft from recovery.
    fireEvent.click(screen.getByTestId('voice-dictation-discard-btn'));
    expect(screen.queryByTestId('voice-dictation-recovery')).toBeNull();
    expect(readVoiceDictationDraft(scope)?.text).toBe('hold prefix new speech');
    expect(readVoiceDictationRecoveryDraft(scope)).toBeNull();
  });

  it('keeps the sole recovery backup intact when active slot writes fail with QuotaExceededError', async () => {
    const scope = 'srv-1:quota-restore';
    writeVoiceDictationRecoveryDraft({
      scope,
      text: 'preserved backup',
      baseText: 'old',
      source: 'overlay',
    });
    const activeKey = voiceDictationDraftKey(scope);
    const storageProto = Object.getPrototypeOf(localStorage);
    const spyTarget = storageProto && Object.prototype.hasOwnProperty.call(storageProto, 'setItem')
      ? storageProto
      : localStorage;
    const origSetItem = spyTarget.setItem;
    const setItemSpy = vi.spyOn(spyTarget, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === activeKey) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      const receiver = spyTarget === localStorage ? localStorage : this;
      return origSetItem.call(receiver, k, v);
    });
    try {
      const { unmount } = render(
        <VoiceOverlay
          open
          initialText="unsent current"
          draftScope={scope}
          onSend={() => 'accepted'}
          onClose={vi.fn()}
        />,
      );
      await vi.advanceTimersByTimeAsync(150);
      fireEvent.click(screen.getByTestId('voice-dictation-restore-btn'));
      expect(setItemSpy).toHaveBeenCalledWith(activeKey, expect.any(String));
      expect(getTextarea().value).toBe('unsent current');
      expect(readVoiceDictationRecoveryDraft(scope)?.text).toBe('preserved backup');
      expect(screen.getByTestId('voice-dictation-recovery')).toBeTruthy();
      unmount();
    } finally {
      setItemSpy.mockRestore();
    }

    // Reopening after reload still finds the intact recovery backup.
    render(
      <VoiceOverlay
        open
        initialText="unsent current"
        draftScope={scope}
        onSend={() => 'accepted'}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(150);
    expect(screen.getByTestId('voice-dictation-recovery')).toBeTruthy();
    expect(readVoiceDictationRecoveryDraft(scope)?.text).toBe('preserved backup');
  });

  it('persists hold-to-talk handoff dictation immediately and hands it back on close when initialDraftBaseText differs', async () => {
    const scope = 'srv-1:hold-handoff';
    const onDismissWithDraft = vi.fn(() => true);
    render(
      <VoiceOverlay
        open
        initialText="prefix spoken text"
        initialDraftBaseText="prefix"
        autoStartListening={false}
        draftScope={scope}
        onSend={() => 'accepted'}
        onDismissWithDraft={onDismissWithDraft}
        onClose={vi.fn()}
      />,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(readVoiceDictationDraft(scope)).toMatchObject({
      text: 'prefix spoken text',
      baseText: 'prefix',
    });

    fireEvent.click(screen.getByLabelText('common.close'));
    expect(onDismissWithDraft).toHaveBeenCalledWith('prefix spoken text');
    expect(readVoiceDictationDraft(scope)).toBeNull();
  });
});
