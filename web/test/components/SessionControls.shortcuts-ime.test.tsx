/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, cleanup, within, waitFor, act } from '@testing-library/preact';
import { TRANSPORT_QUEUE_COMMANDS } from '../../../shared/transport-queue-types.js';
import { SESSION_SEND_DELIVERY_MODES } from '../../../shared/session-send-delivery.js';
import { selectQueueDeliveryMode } from '../fixtures/delivery-mode.js';
import { useRef, useState } from 'preact/hooks';
import { FILE_TRANSFER_LIMITS } from '../../../shared/transport/file-transfer.js';
import { DIRECT_FILE_TRANSFER_ERROR } from '../../../shared/direct-file-transfer.js';
import { HERMES_AGENT_PROVIDER_ID } from '../../../shared/hermes-agent.js';
import { AGY_SDK_PROVIDER_ID } from '../../../shared/agy-agent.js';
import { readFileSync } from 'node:fs';
import * as haptics from '../../src/util/haptics.js';
import { resolve } from 'node:path';
import { SUPPORTED_LOCALES } from '../../src/i18n/locales/index.js';
import { applyUiScale } from '../../src/ui-scale.js';
import { __resetPrefCacheForTests } from '../../src/hooks/usePref.js';
import { PREF_KEY_AUTO_DICTATE_ON_FOCUS } from '../../src/constants/prefs.js';
import { setFileRelayUser } from '../../src/r2-relay-preference.js';
import { loadAgyModelPreference } from '../../src/agy-model-preference.js';

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

vi.mock('react-i18next', async () =>
  (await import('./helpers/session-controls-harness.js')).createI18nMock());

vi.mock('../../src/direct-file-transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/direct-file-transfer.js')>();
  const { harnessState } = await import('./helpers/session-controls-harness.js');
  return {
    ...actual,
    prewarmDirectFileLease: harnessState.directFileTransferMocks.prewarmDirectFileLease,
    uploadFileWithDirectFallback: (...args: Parameters<typeof actual.uploadFileWithDirectFallback>) => (
      harnessState.directFileTransferMocks.useUploadFileWithDirectFallbackMock
        ? harnessState.directFileTransferMocks.uploadFileWithDirectFallback(...args)
        : actual.uploadFileWithDirectFallback(...args)
    ),
  };
});

vi.mock('../../src/api/agent-skills.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createAgentSkillsMock());

vi.mock('../../src/components/QuickInputPanel.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createQuickInputPanelMock());

vi.mock('../../src/components/VoiceOverlay.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createVoiceOverlayMock());

vi.mock('../../src/components/VoiceInput.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/components/VoiceInput.js')>('../../src/components/VoiceInput.js');
  const { harnessState } = await import('./helpers/session-controls-harness.js');
  const { voiceOverlayMock } = harnessState;
  return {
    isVoicePermissionErrorText: actual.isVoicePermissionErrorText,
    isAvailable: () => voiceOverlayMock.inputAvailable,
    startListening: (...args: [
      (text: string, isFinal: boolean) => void,
      ((listening: boolean) => void)?,
      ((error: string) => void)?,
      unknown?,
    ]) => {
      voiceOverlayMock.onResult = args[0];
      voiceOverlayMock.onListeningChange = args[1] ?? null;
      if (voiceOverlayMock.startListening) {
        return voiceOverlayMock.startListening(...args);
      }
      args[1]?.(true);
      return Promise.resolve(true);
    },
    stopListening: (options?: { abort?: boolean }) => {
      if (voiceOverlayMock.stopListening) {
        return voiceOverlayMock.stopListening(options);
      }
      voiceOverlayMock.onListeningChange?.(false);
      return Promise.resolve();
    },
    onAudioLevel: vi.fn(),
    onModelLoading: vi.fn(),
    primeVoiceGesture: vi.fn(() => true),
    cancelVoiceGesturePrime: vi.fn(),
  };
});

vi.mock('../../src/components/AtPicker.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createAtPickerMock());

vi.mock('../../src/components/file-browser-lazy.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createFileBrowserMock());

vi.mock('../../src/api.js', async () =>
  (await import('./helpers/session-controls-harness.js')).createApiMock());

import {
  COMPOSER_HEIGHT_STORAGE_KEY,
  OPENSPEC_LIST_REQUEST_TIMEOUT_MS,
  SessionControls,
  isCaretAtComposerLineBoundary,
  readComposerElementText,
  resetPendingUploadRecoveryForTests,
} from '../../src/components/SessionControls.js';
import { DirectFileTransferFailure } from '../../src/direct-file-transfer.js';
import type { SessionInfo } from '../../src/types.js';
import { INLINE_PASTE_TEXT_CHAR_LIMIT } from '../../src/composer-inline-limit.js';
import { voiceNotepadDraftKey } from '../../src/voice-notepad.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { P2P_CONFIG_MSG } from '@shared/p2p-config-events.js';
import { TRANSPORT_MSG } from '@shared/transport-events.js';
import {
  DEFAULT_INNER_WIDTH,
  harnessState,
  flushAsync,
  readBlobText,
  TEST_OPENSPEC_ADVANCED_ROUNDS,
  makeWs,
  confirmAppendAll,
  gatherSendCalls,
  gatherCancelCalls,
  expectSendPayload,
  expectCancelPayload,
  expectUrgentCancelPayload,
  expectLastSendPayload,
  makeQuickData,
  makeSession,
  makeTransportSession,
  mainSession,
  subSession,
  setupSessionControlsAfterEach,
  setupSessionControlsBeforeEach,
} from './helpers/session-controls-harness.js';

const {
  mockI18n,
  directFileTransferMocks,
  voiceOverlayMock,
  listAgentSkillsMock,
  uploadFileMock,
  deleteAttachmentMock,
  execCommandMock,
  getUserPrefMock,
  saveUserPrefMock,
  fetchSupervisorDefaultsMock,
  patchSessionMock,
  patchSessionSupervisionMock,
  patchSubSessionMock,
  sendSessionViaHttpMock,
  cancelSessionViaHttpMock,
  onUserPrefChangedMock,
} = harnessState;

describe('SessionControls (shortcuts, IME & pickers)', () => {
  afterEach(() => setupSessionControlsAfterEach(__resetPrefCacheForTests));
  beforeEach(() => setupSessionControlsBeforeEach());

  it('pressing Escape in a focused running transport input sends direct cancel', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.keyDown(input, { key: 'Escape' });

    // Transport sessions cancel the SDK turn directly instead of sending
    // `/stop` as chat text.
    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(true);
    expect(gatherSendCalls(ws)).not.toContainEqual(expect.objectContaining({
      sessionName: 'qwen-session',
      text: '/stop',
    }));
    expect(ws.sendInput).not.toHaveBeenCalled();
  });

  it('uses Escape for the same priority Stop selection without optimistic admission', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({
      name: 'qwen-session', agentType: 'qwen', runtimeType: 'transport', state: 'running',
      transportPendingMessageEntries: [{ clientMessageId: 'msg-escape-append', text: 'append from Escape' }],
    })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.keyDown(input, { key: 'Escape' });
    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session', stopAndSendPendingMessageIds: ['msg-escape-append'] });
    expect(gatherCancelCalls(ws)).toHaveLength(1);
    expect(screen.getByText('append from Escape')).toBeDefined();
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
  });

  it('pressing Escape with window focus sends direct cancel for the active transport surface', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    (document.activeElement as HTMLElement | null)?.blur?.();
    fireEvent.keyDown(document, { key: 'Escape' });

    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(true);
    expect(ws.sendInput).not.toHaveBeenCalled();
  });

  it('does not send window-level Escape cancel when the surface is not keyboard-active', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_inactive',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        subSessionId="inactive"
        keyboardActive={false}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(gatherCancelCalls(ws)).toEqual([]);
    expect(ws.sendInput).not.toHaveBeenCalled();
  });

  it('does not send direct cancel on Escape while the @ picker is open', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    try {
      input.textContent = '@';
      fireEvent.input(input);
      expect(screen.getByText('files')).toBeDefined();

      input.focus();
      fireEvent.keyDown(input, { key: 'Escape' });

      expect(gatherCancelCalls(ws)).toEqual([]);
      expect(ws.sendInput).not.toHaveBeenCalled();
    } finally {
      getSelectionSpy.mockRestore();
    }
  });

  it('does not send direct cancel on Escape while a modal preview owns the keyboard', () => {
    const ws = makeWs();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    try {
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({
            name: 'qwen-session',
            agentType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.focus();
      fireEvent.keyDown(input, { key: 'Escape' });

      expect(gatherCancelCalls(ws)).toEqual([]);
      expect(ws.sendInput).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
    }
  });

  it('does not send direct cancel on Escape while an image lightbox owns the keyboard', () => {
    const ws = makeWs();
    const lightbox = document.createElement('div');
    lightbox.className = 'fb-lightbox';
    document.body.appendChild(lightbox);
    // ImageLightbox handles Escape on window. Keep this listener here to pin
    // both sides of the contract: the running session is untouched and the
    // event is still allowed through to close the preview.
    const closeLightbox = vi.fn();
    window.addEventListener('keydown', closeLightbox);
    try {
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({
            name: 'qwen-session',
            agentType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.focus();
      fireEvent.keyDown(input, { key: 'Escape' });

      expect(gatherCancelCalls(ws)).toEqual([]);
      expect(closeLightbox).toHaveBeenCalledTimes(1);
      expect(ws.sendInput).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', closeLightbox);
      lightbox.remove();
    }
  });

  it('does not send direct cancel on Escape during IME composition', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });

    expect(gatherCancelCalls(ws)).toEqual([]);
    expect(ws.sendInput).not.toHaveBeenCalled();
  });

  it('pressing Escape in a focused running transport sub-session uses the same Stop feedback', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.keyDown(input, { key: 'Escape' });

    expectUrgentCancelPayload(ws, { sessionName: 'deck_sub_worker' });
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(true);
    expect(gatherSendCalls(ws)).not.toContainEqual(expect.objectContaining({
      sessionName: 'deck_sub_worker',
      text: '/stop',
    }));
  });

  it('stops inline voice on Escape in focused textarea without stopping the running transport session, then allows normal Escape stop on second press', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    const desktopMic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    fireEvent.click(desktopMic);
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(true);

    voiceOverlayMock.onResult?.('dictated text', false);
    expect(input.textContent).toBe('dictated text');

    fireEvent.keyDown(input, { key: 'Escape' });

    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(false);
    expect(input.textContent).toBe('dictated text');
    expect(gatherCancelCalls(ws)).toEqual([]);
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(false);

    // Held-key auto-repeat from the same physical Escape must NOT cancel the running session.
    fireEvent.keyDown(input, { key: 'Escape', repeat: true });
    expect(gatherCancelCalls(ws)).toEqual([]);
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(false);

    // Second distinct Escape press (repeat=false) after voice stopped triggers normal transport cancel.
    fireEvent.keyDown(input, { key: 'Escape', repeat: false });
    expectUrgentCancelPayload(ws, { sessionName: 'deck_sub_worker' });
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(true);
  });

  it('stops inline voice on Escape from document/mic focus without stopping the running transport session', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    const desktopMic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    fireEvent.click(desktopMic);
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(true);

    // Move focus away from the textarea onto the mic button; Escape must still stop inline voice only.
    desktopMic.focus();
    fireEvent.keyDown(desktopMic, { key: 'Escape' });

    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(false);
    expect(gatherCancelCalls(ws)).toEqual([]);

    // Held-key auto-repeat from the same Escape press on document must NOT trigger transport cancel.
    fireEvent.keyDown(document, { key: 'Escape', repeat: true });
    expect(gatherCancelCalls(ws)).toEqual([]);

    fireEvent.keyDown(document, { key: 'Escape', repeat: false });
    expectUrgentCancelPayload(ws, { sessionName: 'deck_sub_worker' });
  });

  it('suppresses auto-dictate immediate restart after stopping inline voice via Escape while focused', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    __resetPrefCacheForTests();
    getUserPrefMock.mockResolvedValue(true);
    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          serverId="srv-auto-esc"
          activeSession={makeTransportSession({
            name: 'deck_sub_worker',
            agentType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
          })}
          subSessionId="worker"
          quickData={makeQuickData() as any}
        />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const input = screen.getByRole('textbox') as HTMLDivElement;

      fireEvent.click(input);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(input, { key: 'Escape' });
      expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
      expect(gatherCancelCalls(ws)).toEqual([]);

      // Clicking inside the still-focused composer must not immediately restart auto-dictate.
      fireEvent.click(input);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);

      // Blurring and re-clicking starts inline voice again cleanly.
      act(() => input.blur());
      fireEvent.click(input);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
    } finally {
      __resetPrefCacheForTests();
    }
  });

  it('closes an open inline picker before stopping inline voice and protects IME Escape during inline voice', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    // Open inline alias picker (`;`), then start inline voice while picker is open.
    input.textContent = ';';
    fireEvent.input(input);
    expect(screen.getByRole('listbox')).toBeTruthy();

    const desktopMic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    fireEvent.click(desktopMic);
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(true);

    // First Escape closes the picker without stopping voice or session.
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
    expect(gatherCancelCalls(ws)).toEqual([]);

    // Held-key auto-repeat right after closing the picker must stop neither voice nor session.
    fireEvent.keyDown(input, { key: 'Escape', repeat: true });
    expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
    expect(gatherCancelCalls(ws)).toEqual([]);

    // IME Escape while voice is active is also protected (stops neither voice nor session).
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
    expect(gatherCancelCalls(ws)).toEqual([]);
  });

  it('keeps transport Stop enabled even when session state is idle', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const stopBtn = screen.getByRole('button', { name: /^stop$/i }) as HTMLButtonElement;
    const stopIcon = stopBtn.querySelector('.shortcut-btn-stop-icon');
    expect(stopIcon).toBeTruthy();
    expect(stopIcon?.querySelector('.shortcut-btn-stop-ring')).toBeTruthy();
    expect(stopIcon?.querySelector('.shortcut-btn-stop-core')).toBeTruthy();
    expect(stopBtn.classList.contains('is-running')).toBe(false);
    expect(stopBtn.getAttribute('style')).toBeNull();
    expect(stopBtn.disabled).toBe(false);
    fireEvent.click(stopBtn);
    expectUrgentCancelPayload(ws, { sessionName: 'codex-sdk-session' });
    expect(gatherSendCalls(ws)).not.toContainEqual(expect.objectContaining({
      sessionName: 'codex-sdk-session',
      text: '/stop',
    }));
  });

  it('applies .is-running class without inline color style and formats 99+ queued badge on Stop button', () => {
    const ws = makeWs();
    const queuedEntries = Array.from({ length: 105 }, (_, idx) => ({
      clientMessageId: `q-${idx}`,
      text: `msg-${idx}`,
    }));
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: queuedEntries,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const stopBtn = screen.getByRole('button', { name: /^stop$/i }) as HTMLButtonElement;
    expect(stopBtn.classList.contains('is-running')).toBe(true);
    expect(stopBtn.getAttribute('style')).toBeNull();
    expect(stopBtn.querySelector('.shortcut-btn-stop-icon')).toBeTruthy();
    expect(stopBtn.querySelector('.shortcut-btn-stop-queue-count')?.textContent).toBe('99+');
  });

  it('keeps the mobile transport Stop outside the scrollable metadata controls', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const ws = makeWs();
    const { container } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const stopButton = screen.getByRole('button', { name: /^stop$/i });
    const transportShortcuts = stopButton.closest('.shortcuts-transport');
    const metadataScroller = container.querySelector('.shortcuts-meta-scroll');

    expect(transportShortcuts).toBeTruthy();
    expect(metadataScroller).toBeTruthy();
    expect(transportShortcuts?.nextElementSibling).toBe(metadataScroller);
    expect(metadataScroller?.contains(stopButton)).toBe(false);
    expect(metadataScroller?.querySelector('.shortcuts-model')).toBeTruthy();
  });

  it('hides standalone supervision from the compact Auto dropdown while keeping audit available', () => {
    const ws = makeWs();
    fetchSupervisorDefaultsMock.mockResolvedValue({
      backend: 'codex-sdk',
      model: 'gpt-5.4',
      timeoutMs: 12000,
      promptVersion: 'supervision_decision_v1',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            agentType: 'codex-sdk',
            providerFamily: 'openai',
            runtimeType: 'transport',
            model: 'gpt-5.4',
          }],
          controls: {},
        },
        economyTaskPool: { configs: [], controls: {} },
      },
    });
    const defaultView = render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          role: 'brain',
          state: 'idle',
        })}
        onSettings={vi.fn()}
        quickData={makeQuickData() as any}
      />,
    );

    const defaultAuditBtn = screen.getByRole('button', { name: /^Auto$/ });
    expect(defaultAuditBtn.textContent).toContain('Audit');
    expect(defaultAuditBtn.textContent).not.toContain('Supervised');
    expect(defaultAuditBtn.classList.contains('shortcut-btn-auto-active')).toBe(true);
    expect(defaultAuditBtn.classList.contains('shortcut-btn-auto-off')).toBe(false);
    fireEvent.click(defaultAuditBtn);
    expect(document.querySelector('.menu-dropdown-auto')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /(^|\s)supervised$/i })).toBeNull();
    expect(screen.getByRole('button', { name: /supervised_audit$/i })).toBeTruthy();

    defaultView.unmount();

    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          role: 'brain',
          state: 'idle',
          transportConfig: { supervision: { mode: 'off' } },
        })}
        onSettings={vi.fn()}
        quickData={makeQuickData() as any}
      />,
    );

    const autoBtn = screen.getByRole('button', { name: /^Auto$/ });
    expect(autoBtn.textContent).toContain('Auto');
    expect(autoBtn.textContent).not.toContain('Supervised');
    expect(autoBtn.classList.contains('shortcut-btn-auto-off')).toBe(true);
    expect(autoBtn.classList.contains('shortcut-btn-auto-active')).toBe(false);
    fireEvent.click(autoBtn);
    expect(document.querySelector('.menu-dropdown-auto')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /(^|\s)supervised$/i })).toBeNull();
    expect(screen.getByRole('button', { name: /supervised_audit$/i })).toBeTruthy();
  });

  it('keeps the previous Auto mode and shows a specific synchronization error when saving fails', async () => {
    const ws = makeWs();
    fetchSupervisorDefaultsMock.mockResolvedValue({
      backend: 'codex-sdk',
      model: 'gpt-5.4',
      timeoutMs: 12000,
      promptVersion: 'supervision_decision_v1',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            agentType: 'codex-sdk',
            providerFamily: 'openai',
            runtimeType: 'transport',
            model: 'gpt-5.4',
          }],
          controls: {},
        },
        economyTaskPool: { configs: [], controls: {} },
      },
    });
    patchSessionSupervisionMock.mockRejectedValueOnce(new Error('relay_failed'));
    const onTransportConfigSaved = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.4',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
            },
          },
        })}
        onSettings={vi.fn()}
        onTransportConfigSaved={onTransportConfigSaved}
        quickData={makeQuickData() as any}
      />,
    );

    const autoBtn = screen.getByRole('button', { name: /^Auto$/ });
    fireEvent.click(autoBtn);
    expect(screen.queryByRole('button', { name: /(^|\s)supervised$/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /off$/i }));

    await waitFor(() => expect(screen.getByText('Automatic supervision could not be synchronized. Please retry.')).toBeTruthy());
    expect(autoBtn.classList.contains('shortcut-btn-auto-supervised')).toBe(true);
    expect(onTransportConfigSaved).not.toHaveBeenCalled();
    expect(screen.queryByTestId('supervision-mode-toast')).toBeNull();
  });

  it('uses a distinct active visual mode for supervised audit', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          state: 'idle',
          sessionInstanceId: 'brain-instance',
          runtimeEpoch: 'brain-runtime',
          activeModel: 'gpt-5.6',
          providerId: 'openai',
          transportConfig: {
            supervision: {
              mode: 'supervised_audit',
              backend: 'codex-sdk',
              model: 'gpt-5.6',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              auditTargetSessionName: 'deck_sub_peer',
              auditTargetFingerprint: {
                sessionInstanceId: 'peer-instance',
                normalizedModelId: 'claude-opus',
                providerFamily: 'anthropic',
              },
              peerAuditPromptVersion: 'supervision_peer_audit_v1',
            },
          },
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const autoBtn = screen.getByRole('button', { name: /^Auto$/ });
    expect(autoBtn.textContent).toContain('Audit');
    expect(autoBtn.textContent).not.toContain('supervised_audit');
    expect(autoBtn.classList.contains('shortcut-btn-auto-audit')).toBe(true);
    expect(autoBtn.classList.contains('shortcut-btn-auto-supervised')).toBe(false);
    expect(autoBtn.classList.contains('shortcut-btn-auto-active')).toBe(true);
    expect(autoBtn.getAttribute('aria-haspopup')).toBe('menu');
    expect(autoBtn.getAttribute('aria-expanded')).toBe('false');
  });

  it('mounts the accessible Skills control on the left shortcuts bar next to Stop/Target Machine while Quick Audit lives inside Auto dropdown', () => {
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          sessionInstanceId: 'brain-instance',
          runtimeEpoch: 'brain-runtime',
          state: 'idle',
          transportConfig: { supervision: { mode: 'off' } },
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.queryByTestId('peer-audit-icon')).toBeNull();
    const skillsBtn = screen.getByTestId('quick-skills-btn');
    const auto = screen.getByRole('button', { name: /^Auto$/ });
    const leftShortcuts = view.container.querySelector('.shortcuts.shortcuts-transport');
    const targetMachine = leftShortcuts?.querySelector('.shortcuts-target-machine') ?? null;
    expect(skillsBtn.getAttribute('data-testid')).toBe('quick-skills-btn');
    expect(leftShortcuts).toBeTruthy();
    expect(skillsBtn.parentElement).toBe(leftShortcuts);
    expect(targetMachine?.nextElementSibling).toBe(skillsBtn);
    expect(skillsBtn.closest('.shortcuts-meta-scroll')).toBeNull();
    expect(skillsBtn.closest('.shortcuts-model-supervision')).toBeNull();
    expect(auto.previousElementSibling).toBeNull();
    expect(skillsBtn.getAttribute('aria-label')).toBeTruthy();
    expect(skillsBtn.textContent).toContain('skills_btn_label');
    expect(skillsBtn.querySelector('.shortcut-btn-skills-label')).not.toBeNull();
    expect(skillsBtn.querySelector('svg.shortcut-btn-skills-icon')).not.toBeNull();

    fireEvent.click(auto);
    expect(screen.getByTestId('peer-audit-menu-item')).toBeTruthy();

    // Compact non-shell process session keeps Skills inside .shortcuts-terminal-stop-group after Target Machine
    view.rerender(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        compact
        activeSession={{
          name: 'deck_proj_brain',
          project: 'proj',
          role: 'brain',
          agentType: 'claude-code',
          runtimeType: 'process',
          state: 'idle',
        }}
        quickData={makeQuickData() as any}
      />,
    );
    const compactStopGroup = view.container.querySelector('.shortcuts-terminal-stop-group');
    const compactSkills = screen.getByTestId('quick-skills-btn');
    const compactTarget = compactStopGroup?.querySelector('.shortcuts-target-machine') ?? null;
    expect(compactStopGroup).toBeTruthy();
    expect(compactSkills.parentElement).toBe(compactStopGroup);
    expect(compactTarget?.nextElementSibling).toBe(compactSkills);
    expect(compactSkills.closest('.shortcuts-meta-scroll')).toBeNull();

    // Missing serverId hides Skills and avoids empty .shortcuts-model-supervision wrapper when Auto is hidden
    view.rerender(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          role: 'w1',
          parentSession: 'deck_proj_brain',
          state: 'idle',
          transportConfig: { supervision: { mode: 'off' } },
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.queryByTestId('quick-skills-btn')).toBeNull();
    expect(view.container.querySelector('.shortcuts-model-supervision')).toBeNull();
  });

  it('keeps Quick Audit inside Actions menu for a worker transport session without exposing automatic mode', () => {
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          role: 'w1',
          parentSession: 'deck_proj_brain',
          state: 'idle',
          transportConfig: { supervision: { mode: 'off' } },
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const skillsBtn = screen.getByTestId('quick-skills-btn');
    expect(skillsBtn).toBeTruthy();
    expect(skillsBtn.closest('.shortcuts')).toBeTruthy();
    expect(view.container.querySelector('.shortcuts-model-supervision')).toBeNull();
    expect(screen.queryByTestId('peer-audit-icon')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Auto$/ })).toBeNull();
    fireEvent.click(screen.getByTitle('actions'));
    expect(screen.getByTestId('peer-audit-menu-item')).toBeTruthy();
  });

  it('quick audit reuses ordinary @agent orchestration without local state gating', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          sessionInstanceId: undefined,
          runtimeEpoch: undefined,
          state: 'idle',
          transportConfig: { supervision: { mode: 'off' } },
        })}
        sessions={[]}
        subSessions={[{
          sessionName: 'deck_sub_reviewer',
          type: 'claude-code-sdk',
          label: 'Reviewer',
          state: 'unknown',
          parentSession: 'deck_proj_brain',
          activeModel: 'claude-opus-4-7',
        }]}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    expect(screen.getByTestId('quick-agent-delegation-dialog')).toBeDefined();
    expect(screen.getByText('Reviewer')).toBeDefined();
    expect(screen.getByText('claude-opus-4-7')).toBeDefined();
    expect(document.body.textContent).not.toContain('baseline_no_result');
    expect(document.body.textContent).not.toContain('consentTitle');

    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));

    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent.sessionName).toBe('deck_proj_brain');
    expect(sent.text).toContain('You are the current session orchestrator for an agent delegation.');
    expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_reviewer');
    expect(sent.text).toContain('independently audit this session\'s most recent work');
    expect(sent.text).toContain('imcodes send --reply "deck_sub_reviewer"');
    expect(sent.text).toContain('<!-- IMCODES_AUTOMATIC_AUDIT: PASS -->');
    expect(sent.text).toContain('<!-- IMCODES_AUTOMATIC_AUDIT: REWORK -->');
    expect(sent.text).toContain('REWORK is not a stopping response');
    expect(sent.text).toContain('do not merely output REWORK and wait');
    expect(sent.text).toContain('prepare the next audit brief itself');
    expect(sent.text).toContain('send one fresh reply-enabled audit to the same Target ID');
    expect(sent.text).toContain('Repeat repair -> re-audit autonomously until PASS');
    expect(ws.send.mock.calls.some(([message]) => message?.type === 'peer_audit.quick_start')).toBe(false);
    expect(gatherSendCalls(ws).some((payload) => payload?.delegateTarget)).toBe(false);
  });

  it('uses the current UI locale for the full Quick Audit orchestration prompt', () => {
    mockI18n.language = 'zh-CN';
    mockI18n.resolvedLanguage = 'zh-CN';
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[{
          sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain',
        }]}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));

    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent.text).toContain('你是当前会话的代理委派编排者');
    expect(sent.text).toContain('目标 ID（直接传给 send_message，不要再查询）：deck_sub_reviewer');
    expect(sent.text).toContain('独立审计本会话最近的工作');
    expect(sent.text).toContain('修复→复审');
    expect(sent.text).not.toContain('You are the current session orchestrator');
  });

  it('quick delegation bypasses queued-message editing instead of rewriting the queued row', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          project: 'proj',
          role: 'brain',
          state: 'running',
          transportPendingMessages: ['queued original'],
          transportPendingMessageEntries: [{ clientMessageId: 'queued-1', text: 'queued original' }],
        })}
        sessions={[]}
        subSessions={[{
          sessionName: 'deck_sub_reviewer', type: 'claude-code-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain', activeModel: 'opus',
        }]}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /edit/i }));
    expect((screen.getByRole('textbox') as HTMLDivElement).textContent).toBe('queued original');
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));

    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'session.edit_queued_message' }));
    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_reviewer');
    expect((screen.getByRole('textbox') as HTMLDivElement).textContent).toBe('queued original');
    expect(screen.getByText(/queued · edit/i)).toBeDefined();
  });

  it('keeps the Quick dialog open with an inline error when dispatch is rejected locally', () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementationOnce(() => { throw new Error('ws failed'); });
    sendSessionViaHttpMock.mockImplementationOnce(() => { throw new Error('http failed'); });
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[{ sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' }]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));
    expect(screen.getByTestId('quick-agent-delegation-dialog')).toBeDefined();
    expect(screen.getByTestId('quick-agent-delegation-error').textContent).toBe('sendFailed');
  });

  it('rejects custom session-control text inside Quick without closing or sending', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[{ sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' }]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByText('custom'));
    fireEvent.input(screen.getByTestId('quick-agent-delegation-custom'), { target: { value: '/stop check this' } });
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));
    expect(screen.getByTestId('quick-agent-delegation-error').textContent).toBe('warning_control_command');
    expect(gatherSendCalls(ws)).toHaveLength(0);
  });

  it('limits Quick candidates to the current session group, excluding same-project worker records and other roots', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        sessions={[
          makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain', label: 'Self' }),
          makeTransportSession({ name: 'deck_proj_w1', project: 'proj', role: 'w1', label: 'Project peer' }),
          makeTransportSession({ name: 'deck_other_brain', project: 'other', role: 'brain', label: 'Other project' }),
          makeSession({ name: 'deck_proj_shell', project: 'proj', agentType: 'shell', label: 'Shell' }),
        ]}
        subSessions={[
          { sessionName: 'deck_sub_child', type: 'codex-sdk', label: 'Child', state: 'idle', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_busy', type: 'claude-code-sdk', label: 'Busy child', state: 'running', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_sibling', type: 'claude-code-sdk', label: 'Other root child', state: 'running', parentSession: 'deck_proj_w1' },
          { sessionName: 'deck_sub_other', type: 'codex-sdk', label: 'Other child', state: 'idle', parentSession: 'deck_other_brain' },
          { sessionName: 'deck_sub_child', type: 'codex-sdk', label: 'Duplicate child', state: 'idle', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_shell', type: 'shell', label: 'Sub shell', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    const dialog = screen.getByTestId('quick-agent-delegation-dialog');
    expect(within(dialog).getAllByTestId('quick-agent-delegation-candidate')).toHaveLength(2);
    expect(dialog.textContent).toContain('Child');
    expect(dialog.textContent).toContain('Busy child');
    expect(dialog.textContent).not.toContain('Self');
    expect(dialog.textContent).not.toContain('Shell');
    expect(dialog.textContent).not.toContain('Project peer');
    expect(dialog.textContent).not.toContain('Other root child');
    expect(dialog.textContent).not.toContain('Other project');
    expect(dialog.textContent).not.toContain('Other child');
    expect(dialog.textContent).not.toContain('Duplicate child');
  });

  it('keeps stopped, error, unknown, and busy lifecycle snapshots selectable for manual Quick delegation', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[
          { sessionName: 'deck_sub_stopped', type: 'codex-sdk', label: 'Stopped snapshot', state: 'stopped', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_error', type: 'claude-code-sdk', label: 'Error snapshot', state: 'error', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_unknown', type: 'codex-sdk', label: 'Unknown snapshot', state: 'unknown', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_busy', type: 'claude-code-sdk', label: 'Busy snapshot', state: 'running', parentSession: 'deck_proj_brain' },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    const dialog = screen.getByTestId('quick-agent-delegation-dialog');
    const rows = within(dialog).getAllByTestId('quick-agent-delegation-candidate') as HTMLButtonElement[];
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => !row.disabled)).toBe(true);
    expect(dialog.textContent).not.toContain('busy');
    expect(dialog.textContent).not.toContain('unavailable');
    expect(dialog.textContent).not.toContain('statePending');
  });

  it('offers the owning main session and direct siblings when Quick starts from a sub-session', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_sub_current', project: 'proj', role: 'w1' })}
        sessions={[
          makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain', label: 'Project main' }),
          makeTransportSession({ name: 'deck_proj_w1', project: 'proj', role: 'w1', label: 'Hidden worker' }),
        ]}
        subSessions={[
          { sessionName: 'deck_sub_current', type: 'codex-sdk', label: 'Current', state: 'idle', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_sibling', type: 'claude-code-sdk', label: 'Sibling', state: 'idle', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_other', type: 'codex-sdk', label: 'Other root', state: 'idle', parentSession: 'deck_other_brain' },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByTitle('actions'));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    const dialog = screen.getByTestId('quick-agent-delegation-dialog');
    expect(within(dialog).getAllByTestId('quick-agent-delegation-candidate')).toHaveLength(2);
    expect(dialog.textContent).toContain('Project main');
    expect(dialog.textContent).toContain('Sibling');
    expect(dialog.textContent).not.toContain('Current');
    expect(dialog.textContent).not.toContain('Hidden worker');
    expect(dialog.textContent).not.toContain('Other root');
  });

  it('marks enabled Team members in the Quick delegation chooser', async () => {
    getUserPrefMock.mockImplementation(async (key: unknown) => {
      if (typeof key === 'string' && key.startsWith('p2p_session_config:')) {
        return JSON.stringify({
          sessions: {
            deck_sub_team: { enabled: true, mode: 'audit' },
            deck_sub_regular: { enabled: false, mode: 'review' },
          },
          rounds: 1,
        });
      }
      return null;
    });
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[
          { sessionName: 'deck_sub_team', type: 'claude-code-sdk', label: 'Team reviewer', state: 'idle', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_regular', type: 'codex-sdk', label: 'Regular reviewer', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    await flushAsync();
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    const rows = within(screen.getByTestId('quick-agent-delegation-dialog'))
      .getAllByTestId('quick-agent-delegation-candidate');
    expect(rows[0]!.textContent).toContain('Team reviewer');
    expect(rows[0]!.textContent).toContain('p2p_tag');
    expect(rows[1]!.textContent).toContain('Regular reviewer');
    expect(rows[1]!.textContent).not.toContain('p2p_tag');
  });

  it('fails closed with an empty Quick candidate list for an orphaned sub-session', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_sub_orphan', project: 'proj' })}
        sessions={[makeTransportSession({ name: 'deck_other_brain', project: 'other', label: 'Other' })]}
        subSessions={[{
          sessionName: 'deck_sub_orphan', type: 'codex-sdk', label: 'Orphan', state: 'idle', parentSession: null,
        }]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByTitle('actions'));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    expect(screen.getByTestId('quick-agent-delegation-empty')).toBeDefined();
    expect(screen.queryByTestId('quick-agent-delegation-candidate')).toBeNull();
  });

  it('does not consume composer text, quotes, or attachments during Quick delegation', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/quick-proof.png' } });
    const ws = makeWs();
    const onRemoveQuote = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[{ sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' }]}
        quotes={['quoted context']}
        onRemoveQuote={onRemoveQuote}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'draft stays here';
    fireEvent.input(input);
    const file = new File(['png'], 'quick-proof.png', { type: 'image/png' });
    fireEvent.drop(input, { dataTransfer: { files: [file], types: ['Files'], dropEffect: 'copy' } });
    await waitFor(() => expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('quick-proof.png'));

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));

    expect(input.textContent).toBe('draft stays here');
    expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('quick-proof.png');
    expect(onRemoveQuote).not.toHaveBeenCalled();
    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent.text).not.toContain('quoted context');
    expect(sent.text).not.toContain('/tmp/quick-proof.png');
  });

  it('allows Quick delegation while an unrelated composer upload is still in flight', async () => {
    let resolveUpload: ((value: { attachment: { daemonPath: string } }) => void) | null = null;
    uploadFileMock.mockImplementationOnce(() => new Promise((resolve) => { resolveUpload = resolve; }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[{ sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' }]}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const file = new File(['pending'], 'pending.txt', { type: 'text/plain' });
    fireEvent.drop(input, { dataTransfer: { files: [file], types: ['Files'], dropEffect: 'copy' } });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));
    expect(gatherSendCalls(ws)).toHaveLength(1);
    expect(screen.queryByTestId('quick-agent-delegation-error')).toBeNull();

    await act(async () => {
      resolveUpload?.({ attachment: { daemonPath: '/tmp/pending.txt' } });
      await flushAsync();
    });
  });

  it('enables automatic audit without a remembered manual auditor', async () => {
    const ws = makeWs();
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.4',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              maxParseRetries: 1,
            },
          },
        })}
        onSettings={onSettings}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /supervised_audit$/i }));

    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
      'srv1',
      'codex-sdk-session',
      expect.objectContaining({ mode: 'supervised_audit' }),
    ));
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('enables automatic audit without requiring the retired manual auditor fields', async () => {
    const ws = makeWs();
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.4',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              maxParseRetries: 1,
              auditMode: 'audit',
              maxAuditLoops: 0,
            },
          },
        })}
        onSettings={onSettings}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /supervised_audit$/i }));

    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
      'srv1',
      'codex-sdk-session',
      expect.objectContaining({ mode: 'supervised_audit' }),
    ));
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('retires a saved name-only auditor when automatic audit is enabled', async () => {
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.6',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              auditTargetSessionName: 'deck_sub_peer',
              peerAuditPromptVersion: 'supervision_peer_audit_v1',
            },
          },
        })}
        onSettings={onSettings}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /supervised_audit$/i }));
    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
      'srv1',
      'deck_proj_brain',
      expect.not.objectContaining({ auditTargetSessionName: 'deck_sub_peer' }),
    ));
    expect(patchSessionSupervisionMock.mock.calls.at(-1)?.[2]).toMatchObject({ mode: 'supervised_audit' });
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('strips the current manual auditor when quick mode changes', async () => {
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised_audit',
              backend: 'codex-sdk',
              model: 'gpt-5.6-sol',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              auditTargetSessionName: 'deck_sub_peer',
              peerAuditPromptVersion: 'supervision_peer_audit_v1',
            },
          },
        })}
        onSettings={onSettings}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /off$/i }));
    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenLastCalledWith(
      'srv1',
      'deck_proj_brain',
      expect.not.objectContaining({ auditTargetSessionName: 'deck_sub_peer' }),
    ));
    expect(patchSessionSupervisionMock.mock.calls.at(-1)?.[2]).toMatchObject({ mode: 'off' });

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /supervised_audit$/i }));
    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenLastCalledWith(
      'srv1',
      'deck_proj_brain',
      expect.not.objectContaining({ auditTargetSessionName: 'deck_sub_peer' }),
    ));
    expect(patchSessionSupervisionMock.mock.calls.at(-1)?.[2]).toMatchObject({ mode: 'supervised_audit' });
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('keeps legacy fingerprint metadata optional when compact audit is enabled', async () => {
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          state: 'idle',
          sessionInstanceId: 'brain-instance',
          runtimeEpoch: 'brain-runtime',
          activeModel: 'gpt-5.6',
          providerId: 'openai',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.6',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              auditTargetSessionName: 'deck_sub_peer',
              auditTargetFingerprint: {
                sessionInstanceId: 'peer-instance',
                normalizedModelId: 'claude-opus',
                providerFamily: 'anthropic',
              },
              peerAuditPromptVersion: 'supervision_peer_audit_v1',
            },
          },
        })}
        subSessions={[{
          sessionName: 'deck_sub_peer',
          type: 'claude-code-sdk',
          label: 'Peer',
          state: 'idle',
          parentSession: 'deck_proj_brain',
          sessionInstanceId: 'peer-instance',
          runtimeEpoch: 'peer-runtime',
          activeModel: 'claude-opus',
          providerId: 'anthropic',
        }]}
        onSettings={onSettings}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /supervised_audit$/i }));
    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
      'srv1',
      'deck_proj_brain',
      expect.objectContaining({ mode: 'supervised_audit' }),
    ));
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('always shows Session Settings in the Auto dropdown when settings are available', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.4',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              maxParseRetries: 1,
            },
          },
        })}
        onSettings={vi.fn()}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    const autoMenu = document.querySelector('.menu-dropdown-auto');
    expect(autoMenu).toBeTruthy();
    expect(within(autoMenu as HTMLElement).getByRole('button', { name: /settings/i })).toBeDefined();
  });

  it('renders approval controls for active transport chat events', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    await waitFor(() => {
      expect(ws.onMessage).toHaveBeenCalled();
    });
    await flushAsync();

    await act(async () => {
      for (const call of ws.onMessage.mock.calls) {
        const handler = call[0] as ((msg: unknown) => void) | undefined;
        handler?.({
          type: TRANSPORT_MSG.CHAT_APPROVAL,
          sessionId: 'codex-sdk-session',
          requestId: 'approval-1',
          description: 'Allow file write',
          tool: 'shell',
          provider: 'qoder-sdk',
          providerGeneration: 3,
          providerToolUseId: 'tool-approve',
          inputPreview: '{"command":"pwd"}',
        });
      }
    });

    await waitFor(() => {
      expect(screen.getByText('Approval required')).toBeDefined();
      expect(screen.getByText('shell wants approval')).toBeDefined();
      expect(screen.getByText('Allow file write')).toBeDefined();
      expect(screen.getByText('qoder-sdk generation 3 tool tool-approve')).toBeDefined();
      expect(screen.getByText('Input: {"command":"pwd"}')).toBeDefined();
    });

    fireEvent.click(screen.getByRole('button', { name: /^Allow$/ }));
    expect(ws.respondTransportApproval).toHaveBeenCalledWith('codex-sdk-session', 'approval-1', true);
  });

  it('clears stale approval banners when switching between transport sessions', async () => {
    const ws = makeWs();
    const { rerender } = render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'transport-a',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    await waitFor(() => {
      expect(ws.onMessage).toHaveBeenCalled();
    });

    await act(async () => {
      for (const call of ws.onMessage.mock.calls) {
        const handler = call[0] as ((msg: unknown) => void) | undefined;
        handler?.({
          type: TRANSPORT_MSG.CHAT_APPROVAL,
          sessionId: 'transport-a',
          requestId: 'approval-stale',
          description: 'Allow file write',
          tool: 'shell',
        });
      }
    });

    await waitFor(() => {
      expect(screen.getByText('Approval required')).toBeDefined();
    });

    rerender(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'transport-b',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByText('Approval required')).toBeNull();
      expect(screen.queryByText('shell wants approval')).toBeNull();
    });
  });

  it('treats copilot-sdk sessions as transport even when runtimeType is omitted', async () => {
    const ws = makeWs();

    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeSession({
          name: 'copilot-session',
          agentType: 'copilot-sdk',
          state: 'running',
          runtimeType: undefined,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByRole('button', { name: /^Stop$/ })).toBeDefined();
  });

  it('pressing Shift+Enter does not submit', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'multiline';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('ArrowUp/ArrowDown navigates the same history source and restores the draft', () => {
    const ws = makeWs();
    const quickData = makeQuickData();
    quickData.data = {
      history: ['global newest'],
      sessionHistory: {
        'my-session': ['session newest', 'session older'],
      },
      commands: [],
      phrases: [],
    };
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = 'draft text';
    fireEvent.input(input);

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.textContent).toBe('session newest');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.textContent).toBe('session older');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.textContent).toBe('session newest');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.textContent).toBe('draft text');
  });

  it('ignores input keyboard shortcuts while IME composition is active', async () => {
    const ws = makeWs();
    const quickData = makeQuickData();
    quickData.data = {
      history: ['session newest'],
      sessionHistory: {
        'my-session': ['session newest'],
      },
      commands: [],
      phrases: [],
    };
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
    await act(async () => {
      await Promise.resolve();
    });
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = '拼';
    fireEvent.input(input);
    input.dispatchEvent(new Event('compositionstart', { bubbles: true, cancelable: true }));

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.textContent).toBe('拼');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    input.dispatchEvent(new Event('compositionend', { bubbles: true, cancelable: true }));
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.textContent).toBe('session newest');
  });

  it('ignores history navigation when keydown itself is marked composing', () => {
    const ws = makeWs();
    const quickData = makeQuickData();
    quickData.data = {
      history: ['session newest'],
      sessionHistory: {
        'my-session': ['session newest'],
      },
      commands: [],
      phrases: [],
    };
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = 'pin';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'ArrowUp', isComposing: true, keyCode: 229 });
    expect(input.textContent).toBe('pin');
  });

  describe('multiline caret boundary and history edit preservation', () => {
    const placeCollapsedCaret = (node: Node, offset: number) => {
      const sel = window.getSelection();
      const range = document.createRange();
      range.setStart(node, offset);
      range.collapse(true);
      sel?.removeAllRanges();
      sel?.addRange(range);
    };

    const mockRangeClientRects = (impl: (this: Range) => DOMRectList): (() => void) => {
      const proto = Range.prototype as Range & { getClientRects?: (this: Range) => DOMRectList };
      const hadOwn = Object.prototype.hasOwnProperty.call(proto, 'getClientRects');
      const prev = proto.getClientRects;
      proto.getClientRects = impl;
      return () => {
        if (hadOwn && prev) {
          proto.getClientRects = prev;
        } else {
          delete proto.getClientRects;
        }
      };
    };

    const makeRect = (top: number, bottom: number, width = 40): DOMRect => ({
      x: 10,
      y: top,
      top,
      bottom,
      left: 10,
      right: 10 + width,
      width,
      height: bottom - top,
      toJSON: () => ({}),
    } as DOMRect);

    it('detects structural line boundaries across newlines, <br>, <div>/<p>, trailing sentinel <br>, and non-collapsed selection', () => {
      const root = document.createElement('div');
      document.body.appendChild(root);
      try {
        // Text node with explicit \n
        root.textContent = 'line1\nline2';
        placeCollapsedCaret(root.firstChild!, 2);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(true);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);
        placeCollapsedCaret(root.firstChild!, 8);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // <div> blocks (Range.toString() lacks '\n')
        root.innerHTML = '<div>first</div><div>second</div>';
        placeCollapsedCaret(root.children[0].firstChild!, 3);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(true);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);
        placeCollapsedCaret(root.children[1].firstChild!, 2);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // <p> blocks
        root.innerHTML = '<p>p1</p><p>p2</p>';
        placeCollapsedCaret(root.children[1].firstChild!, 1);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // <br> separator vs trailing sentinel <br>
        root.innerHTML = 'alpha<br>beta';
        placeCollapsedCaret(root.childNodes[0], 2);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(true);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);
        placeCollapsedCaret(root.childNodes[2], 2);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // Single line with trailing sentinel <br> does not trap ArrowDown
        root.innerHTML = 'single<br>';
        placeCollapsedCaret(root.childNodes[0], 6);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(true);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // Empty trailing <div><br></div> allows ArrowUp to previous line and ArrowDown to exit
        root.innerHTML = '<div>top</div><div><br></div>';
        placeCollapsedCaret(root.children[1], 0);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // Non-collapsed selection inside multiline composer prevents unexpected history jump
        root.textContent = 'first\nsecond';
        const sel = window.getSelection();
        const nonCollapsed = document.createRange();
        nonCollapsed.setStart(root.firstChild!, 0);
        nonCollapsed.setEnd(root.firstChild!, root.firstChild!.textContent!.length);
        sel?.removeAllRanges();
        sel?.addRange(nonCollapsed);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);
      } finally {
        root.remove();
        window.getSelection()?.removeAllRanges();
      }
    });

    it('detects visually wrapped first/middle/last lines using client rects without explicit newlines', () => {
      const root = document.createElement('div');
      document.body.appendChild(root);
      root.textContent = 'word1 word2 word3 wrapped line';
      const textNode = root.firstChild!;
      // Simulate 3 visual lines: [0..10] at y=10..26, [10..20] at y=30..46, [20..30] at y=50..66
      const restoreRects = mockRangeClientRects(function (this: Range) {
        const len = textNode.textContent?.length ?? 0;
        const start = this.startContainer === textNode ? this.startOffset : 0;
        const end = this.endContainer === textNode ? this.endOffset : len;
        if (this.collapsed) {
          if (start < 10) return [makeRect(10, 26, 0)] as unknown as DOMRectList;
          if (start < 20) return [makeRect(30, 46, 0)] as unknown as DOMRectList;
          return [makeRect(50, 66, 0)] as unknown as DOMRectList;
        }
        const rects: DOMRect[] = [];
        if (start < 10 && end > 0) rects.push(makeRect(10, 26));
        if (start < 20 && end > 10) rects.push(makeRect(30, 46));
        if (end > 20) rects.push(makeRect(50, 66));
        return rects as unknown as DOMRectList;
      });
      try {
        placeCollapsedCaret(textNode, 4);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(true);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);

        placeCollapsedCaret(textNode, 14);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);

        placeCollapsedCaret(textNode, 25);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);
      } finally {
        restoreRects();
        root.remove();
        window.getSelection()?.removeAllRanges();
      }
    });

    it('stays in history navigation when moving inside multiline messages and switches only from first/last line', () => {
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'my-session': ['newest line 1\nnewest line 2', 'older line 1\nolder line 2'],
        },
        commands: [],
        phrases: [],
      };
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
      const input = screen.getByRole('textbox') as HTMLDivElement;

      input.textContent = 'my draft';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 8);

      // Step up from draft -> loads newest multiline item with caret at end (line 2)
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest line 1\nnewest line 2');

      // ArrowUp while still on line 2 must NOT switch to older item or break history state
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest line 1\nnewest line 2');

      // Simulate browser moving caret up to line 1, then pressing ArrowUp -> switches to older item
      placeCollapsedCaret(input.firstChild!, 3);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('older line 1\nolder line 2');

      // Simulate moving caret to line 1 of older item: ArrowDown on line 1 stays in older item
      placeCollapsedCaret(input.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('older line 1\nolder line 2');

      // Move caret to line 2 of older item: ArrowDown returns to newest item, then draft
      placeCollapsedCaret(input.firstChild!, 'older line 1\nolder line 2'.length - 1);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('newest line 1\nnewest line 2');

      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('my draft');
    });

    it('navigates DOM multiline (<div> and <br>) and visually wrapped entries properly', () => {
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'my-session': ['latest wrapped long message content', 'previous'],
        },
        commands: [],
        phrases: [],
      };
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // <div> / <br> DOM structure in composer before leaving draft
      input.innerHTML = '<div>draft1</div><div>draft2</div>';
      placeCollapsedCaret(input.children[1].firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.innerHTML).toBe('<div>draft1</div><div>draft2</div>');

      placeCollapsedCaret(input.children[0].firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('latest wrapped long message content');

      // Visually wrapped recalled history entry via mocked client rects
      const restoreRects = mockRangeClientRects(function (this: Range) {
        const textNode = input.firstChild;
        const text = textNode?.textContent ?? '';
        if (!text.includes('latest wrapped')) return [] as unknown as DOMRectList;
        const start = this.startContainer === textNode ? this.startOffset : 0;
        const end = this.endContainer === textNode ? this.endOffset : text.length;
        if (this.collapsed) {
          return (start < 15 ? [makeRect(10, 26, 0)] : [makeRect(30, 46, 0)]) as unknown as DOMRectList;
        }
        const rects: DOMRect[] = [];
        if (start < 15 && end > 0) rects.push(makeRect(10, 26));
        if (end > 15) rects.push(makeRect(30, 46));
        return rects as unknown as DOMRectList;
      });
      try {
        // Caret on wrapped line 2 -> ArrowUp stays inside entry
        placeCollapsedCaret(input.firstChild!, 22);
        fireEvent.keyDown(input, { key: 'ArrowUp' });
        expect(input.textContent).toBe('latest wrapped long message content');

        // Caret on wrapped line 1 -> ArrowUp moves to older entry
        placeCollapsedCaret(input.firstChild!, 4);
        fireEvent.keyDown(input, { key: 'ArrowUp' });
        expect(input.textContent).toBe('previous');
      } finally {
        restoreRects();
      }
    });

    it('preserves independent edits on visited history items and keeps original draft and stored history intact', () => {
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'my-session': ['msg 0', 'msg 1'],
        },
        commands: [],
        phrases: [],
      };
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // Start with unsent draft
      input.textContent = 'original draft';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 'original draft'.length);

      // Navigate up to index 0, move caret left, and edit index 0
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('msg 0');
      fireEvent.keyDown(input, { key: 'ArrowLeft' });
      input.textContent = 'msg 0 edited';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 2);

      // Navigate up to index 1 and edit index 1
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('msg 1');
      input.textContent = 'msg 1 edited';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 2);

      // Navigate back down to index 0 -> preserves edit to index 0
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('msg 0 edited');

      // Navigate down to draft -> preserves untouched draft
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('original draft');

      // Navigate back up twice -> preserves BOTH edited index 0 and edited index 1
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('msg 0 edited');
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('msg 1 edited');

      // Underlying stored history was never mutated
      expect(quickData.data.sessionHistory['my-session']).toEqual(['msg 0', 'msg 1']);

      // Sending clears temporary navigation edits
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith(
        'send',
        expect.objectContaining({ sessionName: 'my-session', text: 'msg 1 edited' }),
      );
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('msg 0');
    });

    it('preserves trailing empty lines, consecutive blank lines (<br><br>, empty <div><br></div>), and omits sentinel single<br> during lossless edit round-trips', () => {
      // 1. Unit assertions for preserveEditingLines serializer vs normalized default
      const probe = document.createElement('div');
      probe.textContent = 'draft\n\n';
      expect(readComposerElementText(probe)).toBe('draft');
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('draft\n\n');

      probe.innerHTML = 'a<br><br>b';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\n\nb');

      probe.innerHTML = '<div>a</div><div><br></div><div>b</div>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\n\nb');

      probe.innerHTML = '<div>a</div><div><br></div>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\n');

      probe.innerHTML = 'single<br>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('single');

      probe.innerHTML = '<br>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('');

      // 2. Counterexample A & B + DOM blank-line & sentinel round-trips in rendered SessionControls
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'my-session': ['newest original', 'older original'],
        },
        commands: [],
        phrases: [],
      };
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // Counterexample B: unsent draft with trailing empty lines ('draft\n\n')
      input.textContent = 'draft\n\n';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest original');

      // Counterexample A: edit history[0] to have trailing empty lines ('newest edited\n\n')
      input.textContent = 'newest edited\n\n';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 3);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('older original');

      // Also test DOM empty block blank lines on history[1]: <div>x</div><div><br></div><div>y</div>
      input.innerHTML = '<div>x</div><div><br></div><div>y</div>';
      fireEvent.input(input);
      placeCollapsedCaret(input.children[0].firstChild!, 1);

      // Step down to 0 -> preserves 'newest edited\n\n'
      placeCollapsedCaret(input.children[2].firstChild!, 1);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('newest edited\n\n');

      // Step down to -1 -> preserves original draft 'draft\n\n'
      placeCollapsedCaret(input.firstChild!, 'newest edited\n\n'.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('draft\n\n');

      // Step back up to 0, then 1 -> preserves 'newest edited\n\n' and 'x\n\ny'
      placeCollapsedCaret(input.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest edited\n\n');
      placeCollapsedCaret(input.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('x\n\ny');

      // Consecutive <br><br> blank line round-trip on history[0]
      placeCollapsedCaret(input.firstChild!, input.firstChild!.textContent!.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      input.innerHTML = 'a<br><br>b';
      fireEvent.input(input);
      placeCollapsedCaret(input.childNodes[0], 1);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('x\n\ny');
      placeCollapsedCaret(input.firstChild!, input.firstChild!.textContent!.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('a\n\nb');

      // Positive control: single<br> sentinel does NOT inject a fake trailing newline
      input.innerHTML = 'single<br>';
      fireEvent.input(input);
      placeCollapsedCaret(input.childNodes[0], 3);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      placeCollapsedCaret(input.firstChild!, input.firstChild!.textContent!.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('single');

      // Stored history remains untouched and send resets temporary edits
      expect(quickData.data.sessionHistory['my-session']).toEqual(['newest original', 'older original']);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith(
        'send',
        expect.objectContaining({ sessionName: 'my-session', text: 'single' }),
      );
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest original');
    });

    it('treats <br> inside nested inline wrappers as a real line break when followed in the same block while preserving block boundaries and trailing sentinel control', () => {
      // 1. Serializer parity across inline-wrapped <br> shapes
      const probe = document.createElement('div');
      probe.innerHTML = '<span>first<br></span>second';
      expect(readComposerElementText(probe)).toBe('first\nsecond');
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('first\nsecond');

      probe.innerHTML = '<b><i>first<br></i></b>second';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('first\nsecond');

      probe.innerHTML = '<div><span>a<br></span></div><div>b</div>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\nb');

      probe.innerHTML = '<div><b><i>a<br></i></b><span>b</span></div>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\nb');

      probe.innerHTML = '<span>a<br></span><br>b';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\n\nb');

      probe.innerHTML = '<span>single<br></span>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('single');

      probe.innerHTML = '<span>a<br></span><span></span>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a');

      probe.innerHTML = '<b><i><br></i></b>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('');

      // 2. Rendered SessionControls round-trip + structural caret boundary checks
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'my-session': ['newest original', 'older original'],
        },
        commands: [],
        phrases: [],
      };
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // Recall history[0] and edit to <span>first<br></span>second
      input.textContent = 'draft';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 5);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest original');

      input.innerHTML = '<span>first<br></span>second';
      fireEvent.input(input);

      // Caret on line 1 ("first") + ArrowDown stays in composer; caret on line 2 ("second") + ArrowUp stays in composer
      placeCollapsedCaret(input.querySelector('span')!.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.innerHTML).toContain('<span>first<br></span>second');

      placeCollapsedCaret(input.lastChild!, 3);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.innerHTML).toContain('<span>first<br></span>second');

      // ArrowUp from first line switches to history[1]
      placeCollapsedCaret(input.querySelector('span')!.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('older original');

      // Edit history[1] with 2-level inline ancestors <b><i>alpha<br></i></b>beta
      input.innerHTML = '<b><i>alpha<br></i></b>beta';
      fireEvent.input(input);

      // Caret on last line -> ArrowDown back to history[0] preserves 'first\nsecond'
      placeCollapsedCaret(input.lastChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('first\nsecond');

      // ArrowUp back to history[1] preserves 'alpha\nbeta'
      placeCollapsedCaret(input.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('alpha\nbeta');

      // Block-end inline <br> followed by next block does not inject extra blank line
      placeCollapsedCaret(input.firstChild!, 'alpha\nbeta'.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      input.innerHTML = '<div><span>block1<br></span></div><div>block2</div>';
      fireEvent.input(input);
      placeCollapsedCaret(input.children[0].querySelector('span')!.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('alpha\nbeta');
      placeCollapsedCaret(input.firstChild!, 'alpha\nbeta'.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('block1\nblock2');

      // Positive control: inline-wrapped sentinel <span>single<br></span> still strips sentinel BR
      input.innerHTML = '<span>single<br></span>';
      fireEvent.input(input);
      placeCollapsedCaret(input.querySelector('span')!.firstChild!, 3);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      placeCollapsedCaret(input.firstChild!, 'alpha\nbeta'.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('single');

      // Stored history remains untouched and send resets temporary edits
      expect(quickData.data.sessionHistory['my-session']).toEqual(['newest original', 'older original']);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith(
        'send',
        expect.objectContaining({ sessionName: 'my-session', text: 'single' }),
      );
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest original');
    });

    it('clears temporary per-entry navigation edits on session switch and respects modifier/picker guards', () => {
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'sess-a': ['a0', 'a1'],
          'sess-b': ['b0', 'b1'],
        },
        commands: [],
        phrases: [],
      };
      const { rerender } = render(
        <SessionControls ws={ws as any} activeSession={makeSession({ name: 'sess-a' })} quickData={quickData as any} />,
      );
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // Modifier keys never hijack history navigation
      input.textContent = 'draft';
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'ArrowUp', shiftKey: true });
      fireEvent.keyDown(input, { key: 'ArrowUp', ctrlKey: true });
      fireEvent.keyDown(input, { key: 'ArrowUp', metaKey: true });
      fireEvent.keyDown(input, { key: 'ArrowUp', altKey: true });
      expect(input.textContent).toBe('draft');

      // Edit sess-a history[0]
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('a0');
      input.textContent = 'a0 edited';
      fireEvent.input(input);

      // Switch to sess-b then back to sess-a -> edits were cleared cleanly
      rerender(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'sess-b' })} quickData={quickData as any} />);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('b0');

      rerender(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'sess-a' })} quickData={quickData as any} />);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('a0');
    });
  });

  it('keeps the @ picker open and searches files as soon as the user types', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    expect(screen.getByText('files')).toBeDefined();

    input.textContent = '@hello';
    fireEvent.input(input);
    // The chooser is gone, but the picker stays open searching for `hello` —
    // previously this closed the picker and the user had to reopen it and pick
    // "files" by hand before any search happened.
    expect(screen.queryByText('agents')).toBeNull();
    const search = screen.getByTestId('at-picker-search');
    expect(search.getAttribute('data-query')).toBe('hello');

    getSelectionSpy.mockRestore();
  });

  it('does not send immediately after selecting agent and mode; sends an orchestration prompt to the current session after further editing', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));
    expect(screen.getByText('chip_label')).toBeDefined();
    expect(input.textContent).toBe('');

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    input.textContent = 'please review';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_my-project_brain',
      text: expect.stringContaining('You are the current session orchestrator for an agent delegation.'),
    }));
    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_w1');
    expect(sent.text).toContain('Task: please review');
    expect(sent.text).toContain('Prepare one concise, self-contained brief from the current context');
    expect(sent.text).toContain('Do not forward the raw task alone.');
    expect(sent.text).toContain('send_message(target="deck_sub_w1", reply=true)');
    expect(sent.text).toContain('imcodes send --reply "deck_sub_w1"');
    expect(sent).not.toHaveProperty('delegateTarget');

    getSelectionSpy.mockRestore();
  });

  it('inserts session-name-based token even when display label has spaces', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_worker-alpha', type: 'codex', label: 'Worker Alpha', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('Worker Alpha'));

    // Agent delegation is shown as a separate chip, not a P2P token in the input.
    expect(input.textContent).toBe('');
    expect(screen.getByText('chip_label')).toBeDefined();
    getSelectionSpy.mockRestore();
  });

  it('shows the selected mode in the inserted label for single-agent mentions', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));

    expect(input.textContent).toBe('');
    expect(screen.queryByText('discuss')).toBeNull();
    expect(screen.getByText('chip_label')).toBeDefined();
    getSelectionSpy.mockRestore();
  });

  it('@@ opens the Team dropdown (combos/workflows) and strips the trigger, keeping the topic', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'audit this module @@';
    fireEvent.input(input);
    // The @@ trigger is stripped; the preceding text is kept as the discussion topic.
    expect(input.textContent).toBe('audit this module ');
    // The Team dropdown (combos) opens — not the single-agent picker.
    expect(screen.getByText(/mode_audit→mode_review→mode_plan/i)).toBeDefined();
  });

  it('selecting agents from the picker asks the current session to orchestrate delegation instead of direct target dispatch', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));

    input.textContent = 'please review';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent).toMatchObject({
      sessionName: 'deck_my-project_brain',
    });
    expect(sent.text).toContain('You are the current session orchestrator for an agent delegation.');
    expect(sent.text).toContain('Target label: w1');
    expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_w1');
    expect(sent.text).toContain('Task: please review');
    expect(sent.text).not.toContain('Quick Audit cycle after each delegated reply:');
    expect(sent.text).not.toContain('<!-- IMCODES_AUTOMATIC_AUDIT:');
    expect(sent).toHaveProperty('text');
    expect(sent).not.toHaveProperty('delegateTarget');
    expect(sent).not.toHaveProperty('p2pAtTargets');

    getSelectionSpy.mockRestore();
  });

  it('blocks empty delegated tasks with a delegation warning', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(screen.getByText('warning_empty_task')).toBeDefined();
    expect(ws.sendSessionCommand).not.toHaveBeenCalledWith('send', expect.anything());
  });

  it('blocks legacy P2P control tokens while an agent delegation is pending', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));
    input.textContent = '@@all(audit) please review';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(screen.getByText('warning_p2p_tokens')).toBeDefined();
    expect(ws.sendSessionCommand).not.toHaveBeenCalledWith('send', expect.anything());
  });

  it('blocks delegated session control commands without local-canceling the origin', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_my-project_brain',
          project: 'my-project',
          role: 'brain',
          label: 'brain',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));

    input.textContent = '/stop';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(screen.getByText('warning_control_command')).toBeDefined();
    expect(gatherSendCalls(ws)).toHaveLength(0);
    expect(gatherCancelCalls(ws)).toHaveLength(0);
  });

  it('manual @@label(mode) text sends p2pAtTargets when exactly one target resolves', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_plan', type: 'codex', label: 'plan', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@@plan(Audit) check this';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_my-project_brain',
      text: 'check this',
      p2pAtTargets: [
        { session: 'deck_sub_plan', mode: 'audit' },
      ],
    }));
  });

  it('manual @@label(mode) text sends p2pAtTargets when multiple targets resolve', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_plan', type: 'codex', label: 'plan', state: 'idle', parentSession: 'deck_my-project_brain' },
          { sessionName: 'deck_sub_planx', type: 'codex', label: 'planx', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@@plan(Audit) @@planx(Audit) compare';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_my-project_brain',
      text: 'compare',
      p2pAtTargets: [
        { session: 'deck_sub_plan', mode: 'audit' },
        { session: 'deck_sub_planx', mode: 'audit' },
      ],
    }));
  });

  it('when active session is a sub-session, agent picker still shows same-root peers', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={subSession('deck_sub_w2', 'w2')}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
          { sessionName: 'deck_sub_w2', type: 'codex', label: 'w2', state: 'idle', parentSession: 'deck_my-project_brain' },
          { sessionName: 'deck_sub_other', type: 'codex', label: 'other', state: 'idle', parentSession: 'deck_other_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));

    expect(screen.getByText('brain')).toBeDefined();
    expect(screen.getByText('w1')).toBeDefined();
    expect(screen.getByRole('button', { name: 'w2' })).toBeDefined();
    expect(screen.queryByText('other')).toBeNull();

    getSelectionSpy.mockRestore();
  });


});
