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
import { getReconnectOutboxEntry, resetReconnectOutboxForTests } from '../../src/util/reconnect-send-outbox.js';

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
import { readStylesheetWithImports } from '../helpers/read-css.js';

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

async function openVoiceComboConfirmation(ws: ReturnType<typeof makeWs>, sessionName: string) {
  const attachmentPath = `/tmp/${sessionName}.png`;
  sessionStorage.setItem(`rcc_draft_attachments_session:${sessionName}`, JSON.stringify([{
    path: attachmentPath,
    name: `${sessionName}.png`,
    seq: 1,
  }]));
  const onSend = vi.fn();
  render(
    <SessionControls
      ws={ws as any}
      activeSession={makeSession({ name: sessionName })}
      quickData={makeQuickData() as any}
      onSend={onSend}
    />,
  );
  await flushAsync();
  await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));

  fireEvent.click(screen.getByTitle('voice_input'));
  const input = screen.getByRole('textbox') as HTMLDivElement;
  input.textContent = '@';
  fireEvent.input(input);
  fireEvent.click(screen.getByText('mock-select-all-combo'));
  const voiceSend = screen.getByText('voice-overlay-send');
  fireEvent.click(voiceSend);

  const dialog = screen.getByText('combo_send_confirm_title').closest('.dialog') as HTMLElement;
  return { attachmentPath, dialog, onSend, voiceSend };
}

describe('SessionControls (attachments & uploads)', () => {
  afterEach(() => setupSessionControlsAfterEach(__resetPrefCacheForTests));
  beforeEach(() => setupSessionControlsBeforeEach());

  // ── File upload tests ─────────────────────────────────────────────────────

  it('shows upload button in compact card composer when serverId is provided', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
        compact
      />,
    );
    expect(screen.getByTitle('upload_file')).toBeDefined();
  });

  it('shows upload button in regular chat composer when serverId is provided', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );
    expect(screen.getByTitle('upload_file')).toBeDefined();
  });

  it('does not show desktop paste-upload hint in compact card composer', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        compact
      />,
    );
    expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('Send to my-project…');
  });

  it('keeps normal plain-text paste inline for short clipboard content', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? 'short inline paste' : '',
      },
    });

    expect(execCommandMock).toHaveBeenCalledWith('insertText', false, 'short inline paste');
    expect(input.textContent).toBe('short inline paste');
    expect(uploadFileMock).not.toHaveBeenCalled();
  });

  it('converts pasted [RemoteDesktop: <name> | id=<id>] citations to ^^(<id>)-(<name>) in the composer', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => (
          type === 'text/plain'
            ? 'Check [RemoteDesktop: 211 | id=9535523706] and [RemoteDesktop: Host (win) | id=5338050480]'
            : ''
        ),
      },
    });

    expect(execCommandMock).toHaveBeenCalledWith(
      'insertText',
      false,
      'Check ^^(9535523706)-(211) and ^^(5338050480)-(Host (win))',
    );
    expect(readComposerElementText(input)).toBe('Check ^^(9535523706)-(211) and ^^(5338050480)-(Host (win))');
    expect(input.querySelectorAll('.composer-token-chip.chat-remote-desktop-chip')).toHaveLength(2);
    expect(uploadFileMock).not.toHaveBeenCalled();
  });

  it('converts pasted [RemoteDesktop: <name> | id=<id>] with unmatched parens and Markdown punctuation into round-trippable ^^(<id>)-(<name>)', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => (
          type === 'text/plain'
            ? 'Run on [RemoteDesktop: Host (west *prod* | id=9535523706] and [RemoteDesktop: legacy-alias | id=legacy-alias]'
            : ''
        ),
      },
    });

    expect(execCommandMock).toHaveBeenCalledWith(
      'insertText',
      false,
      'Run on ^^(9535523706)-(Host \uFF08west *prod*) and ^^(legacy-alias)',
    );
    expect(readComposerElementText(input)).toBe('Run on ^^(9535523706)-(Host \uFF08west *prod*) and ^^(legacy-alias)');
    expect(input.querySelectorAll('.composer-token-chip.chat-remote-desktop-chip')).toHaveLength(2);
  });

  it('uploads dropped files through the same composer attachment path as paste', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/dropped-image.png' } });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    const droppedFile = new File(['png'], 'dropped-image.png', { type: 'image/png' });
    const dataTransfer = {
      files: [droppedFile],
      types: ['Files'],
      dropEffect: 'none',
    };

    fireEvent.dragEnter(input, { dataTransfer });
    expect(input.classList.contains('controls-input-file-drag-over')).toBe(true);
    expect(dataTransfer.dropEffect).toBe('copy');

    fireEvent.drop(input, { dataTransfer });

    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
    expect(uploadFileMock.mock.calls[0]?.[0]).toBe('srv-1');
    expect(uploadFileMock.mock.calls[0]?.[1]).toBe(droppedFile);
    await waitFor(() => {
      expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
      expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('dropped-image.png');
    });
    expect(input.classList.contains('controls-input-file-drag-over')).toBe(false);
  });

  it('uploads files dropped anywhere in the session drop target with a visible overlay', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/session-drop.pdf' } });
    function Harness() {
      const dropTargetRef = useRef<HTMLDivElement>(null);
      return (
        <div ref={dropTargetRef} data-testid="session-drop-target">
          <div data-testid="session-body">chat body</div>
          <SessionControls
            ws={makeWs() as any}
            activeSession={makeSession()}
            quickData={makeQuickData() as any}
            serverId="srv-1"
            fileDropTargetRef={dropTargetRef}
          />
        </div>
      );
    }

    render(<Harness />);

    const target = screen.getByTestId('session-drop-target') as HTMLDivElement;
    const droppedFile = new File(['pdf'], 'session-drop.pdf', { type: 'application/pdf' });
    const dataTransfer = {
      files: [droppedFile],
      types: ['Files'],
      dropEffect: 'none',
    };

    fireEvent.dragEnter(target, { dataTransfer });

    expect(document.querySelector('.session-file-drop-overlay')).toBeTruthy();
    expect(document.querySelector('.session-file-drop-title')?.textContent).toBe('Drop files to upload');
    expect(dataTransfer.dropEffect).toBe('copy');

    fireEvent.drop(target, { dataTransfer });

    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
    expect(uploadFileMock.mock.calls[0]?.[0]).toBe('srv-1');
    expect(uploadFileMock.mock.calls[0]?.[1]).toBe(droppedFile);
    await waitFor(() => expect(document.querySelector('.session-file-drop-overlay')).toBeFalsy());
  });

  it('converts oversized plain-text paste into an attachment upload', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/pasted-text.txt' } });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    const longText = 'x'.repeat(13000);
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? longText : '',
      },
    });

    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
    const uploadedFile = uploadFileMock.mock.calls[0]?.[1] as File;
    expect(uploadedFile).toBeInstanceOf(File);
    expect(uploadedFile.name).toMatch(/^pasted-text-.*\.txt$/);
    expect(await readBlobText(uploadedFile)).toBe(longText);
    expect(execCommandMock).not.toHaveBeenCalled();
    expect(input.textContent).toBe('');
    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toMatch(/^pasted-text-.*\.txt$/);
    });

    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    // R3 v2 PR-ρ/υ — attachment text-prefix keeps the short tag and
    // maps it to the full daemon path so the LLM can open the file.
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: '#1:(/tmp/pasted-text.txt)',
    });
  });

  describe('voice notepad send', () => {
    // Its own session name: a failed upload deliberately stays in the
    // composer's module-level upload list, which is keyed by session, and must
    // not leak into the upload tests that use 'my-session'.
    const SESSION = 'notepad-session';
    beforeEach(resetPendingUploadRecoveryForTests);

    function renderForNotepad(ws: ReturnType<typeof makeWs>) {
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: SESSION })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      fireEvent.click(screen.getByTitle('voice_input'));
    }

    function reviewedNotepad(transcript: string) {
      const onAccepted = vi.fn();
      voiceOverlayMock.notepad = { instruction: 'Summarize it', transcript, onAccepted };
      voiceOverlayMock.result = null;
      return onAccepted;
    }

    it('sends a transcript at the inline limit as one ordinary message to its own session', async () => {
      const ws = makeWs();
      renderForNotepad(ws);
      const transcript = 'x'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT);
      const onAccepted = reviewedNotepad(transcript);

      fireEvent.click(screen.getByText('voice-notepad-send'));
      await expect(voiceOverlayMock.result).resolves.toBe('accepted');

      expect(uploadFileMock).not.toHaveBeenCalled();
      expectSendPayload(ws, {
        sessionName: SESSION,
        text: `Summarize it\n\nnotepad_transcript_label\n\n${transcript}`,
      });
      expect(onAccepted).toHaveBeenCalledTimes(1);
    });

    it('uploads a longer transcript as Markdown and sends the instruction referencing that file', async () => {
      uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/voice-notepad.md' } });
      const ws = makeWs();
      renderForNotepad(ws);
      const transcript = 'y'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1);
      const onAccepted = reviewedNotepad(transcript);

      fireEvent.click(screen.getByText('voice-notepad-send'));
      await expect(voiceOverlayMock.result).resolves.toBe('accepted');

      expect(uploadFileMock).toHaveBeenCalledTimes(1);
      expect(uploadFileMock.mock.calls[0]?.[0]).toBe('srv-1');
      const uploaded = uploadFileMock.mock.calls[0]?.[1] as File;
      expect(uploaded.name).toMatch(/^voice-notepad-.*\.md$/);
      expect(await readBlobText(uploaded)).toBe(transcript);
      // The transcript itself never rides in the message: only its reference.
      expectSendPayload(ws, {
        sessionName: SESSION,
        text: `#1:(/tmp/voice-notepad.md) Summarize it\n\nTranscript attached as ${uploaded.name}`,
      });
      expect(gatherSendCalls(ws).some((call) => String((call as { text?: unknown }).text).includes(transcript)))
        .toBe(false);
      expect(onAccepted).toHaveBeenCalledTimes(1);
    });

    it('sends nothing and reports failure when the transcript upload fails', async () => {
      uploadFileMock.mockRejectedValueOnce(new Error('network down'));
      const ws = makeWs();
      renderForNotepad(ws);
      const onAccepted = reviewedNotepad('z'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1));

      fireEvent.click(screen.getByText('voice-notepad-send'));
      await expect(voiceOverlayMock.result).resolves.toBe('rejected');
      expect(gatherSendCalls(ws)).toHaveLength(0);
      expect(onAccepted).not.toHaveBeenCalled();
    });

    it('binds the notepad draft to the session it was opened from, main and sub-sessions alike', () => {
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession({ name: SESSION })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      expect(voiceOverlayMock.props?.draftScope).toBe(`srv-1:session:${SESSION}`);
      expect(voiceOverlayMock.props?.sessionLabel).toBeTruthy();

      cleanup();
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession({ name: 'deck_sub_worker' })}
          subSessionId="worker-1"
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      expect(voiceOverlayMock.props?.draftScope).toBe('srv-1:sub:worker-1');
    });

    // Another file still uploading makes the composer refuse a send, leaving
    // the notepad's uploaded transcript behind: the realistic way it outlives
    // the attempt that uploaded it.
    async function openNotepadWithAnUploadInFlight(ws: ReturnType<typeof makeWs>) {
      let failSlowUpload!: (error: Error) => void;
      uploadFileMock.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        failSlowUpload = reject;
      }));
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: SESSION })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      fireEvent.paste(screen.getByRole('textbox'), {
        clipboardData: {
          files: [new File(['slow'], 'slow.txt', { type: 'text/plain' })],
          getData: () => '',
        },
      });
      await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByTitle('voice_input'));
      // Dismiss the failed upload so the next send can use the retained notepad.
      return async () => {
        await act(async () => {
          failSlowUpload(new Error('slow upload failed'));
          await Promise.resolve();
        });
        fireEvent.click(screen.getByRole('button', { name: /dismiss_failure: slow\.txt/ }));
      };
    }

    async function sendNotepad(transcript: string) {
      reviewedNotepad(transcript);
      fireEvent.click(screen.getByText('voice-notepad-send'));
      return voiceOverlayMock.result;
    }

    function attachedNames(): string[] {
      return Array.from(document.querySelectorAll('.attachment-badge-name')).map((node) => node.textContent ?? '');
    }

    function notepadUploads(): File[] {
      return uploadFileMock.mock.calls
        .map((call) => call[1] as File)
        .filter((file) => /^voice-notepad-.*\.md$/.test(file.name));
    }

    it('reuses the uploaded transcript when the same notepad is sent again', async () => {
      const ws = makeWs();
      const unblock = await openNotepadWithAnUploadInFlight(ws);
      uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/notepad-a.md' } });
      const transcript = 'q'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1);

      await expect(sendNotepad(transcript)).resolves.toBe('rejected');
      await unblock();
      await expect(sendNotepad(transcript)).resolves.toBe('accepted');

      expect(notepadUploads()).toHaveLength(1);
      expectLastSendPayload(ws, {
        sessionName: SESSION,
        text: `#1:(/tmp/notepad-a.md) Summarize it\n\nTranscript attached as ${notepadUploads()[0]!.name}`,
      });
    });

    it('replaces the uploaded transcript when the notepad was edited, never sending both', async () => {
      const ws = makeWs();
      const unblock = await openNotepadWithAnUploadInFlight(ws);
      uploadFileMock
        .mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/notepad-a.md' } })
        .mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/notepad-b.md' } });

      await expect(sendNotepad('a'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1))).resolves.toBe('rejected');
      await unblock();
      await expect(sendNotepad('b'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1))).resolves.toBe('accepted');

      expect(notepadUploads()).toHaveLength(2);
      expect(deleteAttachmentMock).toHaveBeenCalledWith('srv-1', 'notepad-a.md');
      expectLastSendPayload(ws, {
        sessionName: SESSION,
        text: `#1:(/tmp/notepad-b.md) Summarize it\n\nTranscript attached as ${notepadUploads()[1]!.name}`,
      });
    });

    it('drops the uploaded transcript when the edited notepad is now short enough to go inline', async () => {
      const ws = makeWs();
      const unblock = await openNotepadWithAnUploadInFlight(ws);
      uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/notepad-a.md' } });

      await expect(sendNotepad('a'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1))).resolves.toBe('rejected');
      await unblock();
      await expect(sendNotepad('short now')).resolves.toBe('accepted');

      expect(deleteAttachmentMock).toHaveBeenCalledWith('srv-1', 'notepad-a.md');
      expectLastSendPayload(ws, {
        sessionName: SESSION,
        text: 'Summarize it\n\nnotepad_transcript_label\n\nshort now',
      });
    });

    it('removes the uploaded transcript from the composer when the overlay closes without sending', async () => {
      const ws = makeWs();
      await openNotepadWithAnUploadInFlight(ws);
      uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/notepad-a.md' } });

      await expect(sendNotepad('a'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1))).resolves.toBe('rejected');
      await waitFor(() => expect(attachedNames()).toContain(notepadUploads()[0]!.name));
      fireEvent.click(screen.getByText('voice-overlay-close'));

      await waitFor(() => expect(attachedNames()).not.toContain(notepadUploads()[0]!.name));
      expect(deleteAttachmentMock).toHaveBeenCalledWith('srv-1', 'notepad-a.md');
      expect(gatherSendCalls(ws)).toHaveLength(0);
    });

    it('marks the voice button while an unfinished notepad is saved for this session', () => {
      localStorage.setItem(voiceNotepadDraftKey(`srv-1:session:${SESSION}`), JSON.stringify({
        version: 1,
        scope: `srv-1:session:${SESSION}`,
        text: 'left over',
        segments: [],
        startedAt: 1,
        updatedAt: 2,
      }));
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession({ name: SESSION })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const button = screen.getByTitle('notepad_draft_indicator');
      expect(button.getAttribute('data-notepad-draft')).toBe('true');
    });
  });

  /*
   * R3 v2 PR-ρ — User feedback: "上传或者文件的时候, 要增加个 id-[number]
   * 的功能, 方便发文字的时候引用那个文件" + "id 还是原来的 id 只是加一
   * 个下划线和数字, 每次上传递增. 发送后从1重新开始. #1图片 #2图片
   * 这样 llm 可以快速理解并引用图片". Each composer attachment now
   * carries a sequential `seq` (1, 2, 3, ...) surfaced as a `#N`
   * prefix in the badge AND folded into the send-payload text as
   * `#N:(full path)` so the LLM can resolve each short reference to
   * an actual readable file path. Counter resets on send (the
   * attachments array is wiped by `clearComposer`).
   */
  it('R3 v2 PR-ρ/υ — multi-attachment uploads get sequential #N tags + full-path text references', async () => {
    let nextDaemonPath = '/tmp/file-a.png';
    uploadFileMock.mockImplementation(async () => ({ attachment: { daemonPath: nextDaemonPath } }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    // Upload via paste — same code path as the file input but the
    // ClipboardEvent lets us deliver fresh File objects on each call
    // without re-defining a non-configurable `files` property on the
    // hidden file input.
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();

    const fileA = new File(['aaa'], 'screenshot.png', { type: 'image/png' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [fileA],
        getData: () => '',
      },
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
    });

    nextDaemonPath = '/tmp/file-b.png';
    const fileB = new File(['bbb'], 'logs.txt', { type: 'text/plain' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [fileB],
        getData: () => '',
      },
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(screen.getByTestId('attachment-tag-2').textContent).toBe('#2');
    });

    input.textContent = 'compare #1 and #2';
    fireEvent.input(input);

    // Send → text should carry both #N:(full path) references in upload order.
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: '#1:(/tmp/file-a.png) #2:(/tmp/file-b.png) compare #1 and #2',
    });

    // After send the attachments array is wiped → counter naturally resets.
    await waitFor(() => {
      expect(screen.queryByTestId('attachment-tag-1')).toBeNull();
    });
    nextDaemonPath = '/tmp/file-c.png';
    const fileC = new File(['ccc'], 'next.md', { type: 'text/markdown' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [fileC],
        getData: () => '',
      },
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(3));
    await waitFor(() => {
      expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
    });
  });

  it('sends the current attachment snapshot through the voice composer path', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { id: 'f670d9589bc3d1b2647a7cd4a98efdeb', daemonPath: '/tmp/voice-proof.png' } });
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'voice-attachment-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-voice"
        onSend={onSend}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['voice'], 'voice-proof.png', { type: 'image/png' })],
        getData: () => '',
      },
    });
    await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));

    fireEvent.click(screen.getByTitle('voice_input'));
    fireEvent.click(screen.getByText('voice-overlay-send'));

    expectSendPayload(ws, {
      sessionName: 'voice-attachment-session',
      text: '#1:(/tmp/voice-proof.png) voice combo message',
    });
    expect(onSend).toHaveBeenCalledWith(
      'voice-attachment-session',
      '#1:(/tmp/voice-proof.png) voice combo message',
      expect.objectContaining({
        attachments: [expect.objectContaining({
          id: 'f670d9589bc3d1b2647a7cd4a98efdeb',
          daemonPath: '/tmp/voice-proof.png',
        })],
      }),
    );
    expect(screen.queryByTestId('attachment-tag-1')).toBeNull();
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
  });

  it('keeps voice text and uploaded attachments retryable while another upload is active', async () => {
    let resolveSecondUpload!: (value: { attachment: { daemonPath: string } }) => void;
    uploadFileMock
      .mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/voice-ready.png' } })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecondUpload = resolve; }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'voice-upload-active' })}
        quickData={makeQuickData() as any}
        serverId="srv-voice"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: { files: [new File(['ready'], 'ready.png', { type: 'image/png' })], getData: () => '' },
    });
    await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));
    fireEvent.paste(input, {
      clipboardData: { files: [new File(['pending'], 'pending.png', { type: 'image/png' })], getData: () => '' },
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByTitle('voice_input'));
    fireEvent.click(screen.getByText('voice-overlay-send'));

    expect(gatherSendCalls(ws)).toHaveLength(0);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
    resolveSecondUpload({ attachment: { daemonPath: '/tmp/voice-pending.png' } });
  });

  it('keeps the voice transcript open when the active session disappears before payload construction', () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'voice-session-removed' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByTitle('voice_input'));
    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={null}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByText('voice-overlay-send'));

    expect(gatherSendCalls(ws)).toHaveLength(0);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
  });

  it('keeps the voice transcript and attachment snapshot after a synchronous local send rejection', async () => {
    const sessionName = 'voice-local-rejection';
    sessionStorage.setItem(`rcc_draft_attachments_session:${sessionName}`, JSON.stringify([{
      path: '/tmp/voice-retry.png',
      name: 'voice-retry.png',
      seq: 1,
    }]));
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementationOnce(() => {
      throw Object.assign(new Error('local voice send rejected'), { status: 403 });
    });
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: sessionName })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));

    fireEvent.click(screen.getByTitle('voice_input'));
    fireEvent.click(screen.getByText('voice-overlay-send'));

    expect(onSend).toHaveBeenCalledWith(
      sessionName,
      '#1:(/tmp/voice-retry.png) voice combo message',
      expect.objectContaining({ localFailure: 'local voice send rejected' }),
    );
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
  });

  it('keeps a voice combo retryable when confirmation is cancelled', async () => {
    const ws = makeWs();
    const { dialog } = await openVoiceComboConfirmation(ws, 'voice-combo-cancel');

    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
    expect(gatherSendCalls(ws)).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: /^cancel$/i }));

    expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
    expect(gatherSendCalls(ws)).toHaveLength(0);
  });

  it('closes a confirmed voice combo exactly once and cannot resend its old transcript', async () => {
    const ws = makeWs();
    const { attachmentPath, dialog, onSend } = await openVoiceComboConfirmation(ws, 'voice-combo-success');
    const confirm = within(dialog).getByRole('button', { name: /^send$/i });

    fireEvent.click(confirm);
    fireEvent.click(confirm);

    expectLastSendPayload(ws, {
      sessionName: 'voice-combo-success',
      text: `#1:(${attachmentPath}) voice combo message`,
      p2pMode: 'audit>review>plan',
    });
    expect(gatherSendCalls(ws)).toHaveLength(1);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
    expect(screen.queryByTestId('attachment-tag-1')).toBeNull();
  });

  it('retains a voice combo and attachments when confirmed local send rejects', async () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementationOnce(() => {
      throw Object.assign(new Error('confirmed voice combo forbidden'), { status: 403 });
    });
    const { dialog, onSend } = await openVoiceComboConfirmation(ws, 'voice-combo-reject');

    fireEvent.click(within(dialog).getByRole('button', { name: /^send$/i }));

    expect(onSend).toHaveBeenCalledWith(
      'voice-combo-reject',
      expect.stringContaining('voice combo message'),
      expect.objectContaining({ localFailure: 'confirmed voice combo forbidden' }),
    );
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
  });

  it('renders independent progress rows for a concurrent multi-file upload batch', async () => {
    type UploadResolver = (value: { attachment: { daemonPath: string } }) => void;
    const pendingUploads: Array<{
      file: File;
      onProgress?: (pct: number) => void;
      resolve: UploadResolver;
    }> = [];
    uploadFileMock.mockImplementation((_serverId: string, file: File, onProgress?: (pct: number) => void) => (
      new Promise<{ attachment: { daemonPath: string } }>((resolve) => {
        pendingUploads.push({ file, onProgress, resolve });
      })
    ));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    const alpha = new File(['aaa'], 'alpha.txt', { type: 'text/plain' });
    const beta = new File(['bbb'], 'beta.txt', { type: 'text/plain' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [alpha, beta],
        getData: () => '',
      },
    });

    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2));
    expect(pendingUploads.map((entry) => entry.file.name)).toEqual(['alpha.txt', 'beta.txt']);
    expect(screen.queryByText('Measuring speed')).toBeNull();
    expect(screen.queryByText('Calculating ETA')).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 300));
    await act(async () => {
      pendingUploads[0].onProgress?.(24);
      pendingUploads[1].onProgress?.(68);
      pendingUploads[0].onProgress?.(12);
    });

    const rows = screen.getAllByTestId('composer-upload-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('alpha.txt')).toBeDefined();
    expect(within(rows[1]).getByText('beta.txt')).toBeDefined();
    const transportBadges = screen.getAllByTestId('composer-upload-transport');
    expect(transportBadges.map((node) => node.textContent)).toEqual([
      'relay',
      'relay',
    ]);
    expect(transportBadges.every((node) => (
      node.getAttribute('data-transport') === 'relay'
      && node.classList.contains('composer-upload-transport-relay')
    ))).toBe(true);
    expect(rows.every((row) => (
      row.getAttribute('data-transport') === 'relay'
      && row.classList.contains('composer-upload-row-relay')
    ))).toBe(true);
    const progressBars = screen.getAllByRole('progressbar');
    expect(progressBars.map((bar) => bar.getAttribute('aria-valuenow'))).toEqual(['24', '68']);
    expect(progressBars.every((bar) => bar.classList.contains('composer-upload-progress-track'))).toBe(true);
    const stats = screen.getAllByTestId('composer-upload-stats');
    expect(stats).toHaveLength(2);
    expect(stats[0].textContent).toContain('/s');
    expect(stats[0].textContent).toContain('Elapsed');
    expect(stats[0].textContent).toContain('ETA');

    await act(async () => {
      pendingUploads[1].resolve({ attachment: { daemonPath: '/tmp/beta.txt' } });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getAllByRole('progressbar').map((bar) => bar.getAttribute('aria-valuenow'))).toEqual(['24', '100']);
    });
    expect(screen.getByRole('button', { name: 'Stop uploading alpha.txt' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop uploading beta.txt' })).toBeNull();

    await act(async () => {
      pendingUploads[0].resolve({ attachment: { daemonPath: '/tmp/alpha.txt' } });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryAllByTestId('composer-upload-row')).toHaveLength(0);
      expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
      expect(screen.getByTestId('attachment-tag-2').textContent).toBe('#2');
    });
    const badges = document.querySelectorAll('.attachment-badge');
    expect(badges[0].querySelector('.attachment-badge-name')?.textContent).toBe('alpha.txt');
    expect(badges[1].querySelector('.attachment-badge-name')?.textContent).toBe('beta.txt');
  });

  it('disables sending while an attachment upload is still in flight', async () => {
    let resolveUpload: ((value: { attachment: { daemonPath: string } }) => void) | null = null;
    uploadFileMock.mockImplementation(() => new Promise((resolve) => {
      resolveUpload = resolve;
    }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'send after upload';
    fireEvent.input(input);
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['aaa'], 'pending.txt', { type: 'text/plain' })],
        getData: () => '',
      },
    });

    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
    const sendBtn = screen.getByRole('button', { name: /send/i }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    fireEvent.click(sendBtn);
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    await act(async () => {
      resolveUpload?.({ attachment: { daemonPath: '/tmp/pending.txt' } });
      await Promise.resolve();
    });

    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    fireEvent.click(sendBtn);
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: '#1:(/tmp/pending.txt) send after upload',
    });
  });

  it('requires confirmation before stopping an upload and aborts without showing a failure', async () => {
    let observedSignal: AbortSignal | undefined;
    uploadFileMock.mockImplementation((_serverId, _file, _onProgress, _clientUploadId, signal: AbortSignal) => {
      observedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const error = new Error('upload_canceled');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    });
    const confirmSpy = vi.spyOn(window, 'confirm');
    try {
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession({ name: 'my-session' })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );

      const input = screen.getByRole('textbox');
      fireEvent.paste(input, {
        clipboardData: {
          files: [new File(['pending'], 'pending.txt', { type: 'text/plain' })],
          getData: () => '',
        },
      });

      const stop = await screen.findByRole('button', { name: 'Stop uploading pending.txt' });
      fireEvent.click(stop);
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(observedSignal?.aborted).toBe(false);
      expect(stop.getAttribute('aria-label')).toBe('Stop uploading pending.txt?');

      fireEvent.click(stop);
      await waitFor(() => expect(document.querySelector('[data-testid="composer-upload-row"]')).toBeNull());
      expect(observedSignal?.aborted).toBe(true);
      expect(screen.queryByText('Upload failed')).toBeNull();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('keeps a failed 99%-phase upload visible and retries the same File instead of failing silently', async () => {
    const file = new File(['resume me'], 'failed-at-99.txt', { type: 'text/plain', lastModified: 123 });
    uploadFileMock
      .mockImplementationOnce((_serverId: string, _file: File, onProgress?: (pct: number) => void) => {
        onProgress?.(99);
        return Promise.reject(new Error('transient network failure'));
      })
      .mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/failed-at-99.txt' } });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [file], getData: () => '' },
    });

    const retry = await screen.findByRole('button', { name: 'retry: failed-at-99.txt' });
    const failedRow = screen.getByText('failed-at-99.txt').closest('[data-testid="composer-upload-row"]') as HTMLElement;
    expect(within(failedRow).getByText('failed-at-99.txt')).toBeTruthy();
    expect(within(failedRow).getByTestId('composer-upload-progress').textContent).toBe('99%');
    expect(uploadFileMock).toHaveBeenCalledTimes(1);

    fireEvent.click(retry);
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2));
    expect(uploadFileMock.mock.calls[0]?.[1]).toBe(file);
    expect(uploadFileMock.mock.calls[1]?.[1]).toBe(file);
    await waitFor(() => {
      expect(screen.queryByTestId('composer-upload-row')).toBeNull();
      expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('failed-at-99.txt');
    });
  });

  it.each([
    ['status recovery', '/tmp/recovered-status.txt'],
    ['relay fallback', '/tmp/recovered-relay.txt'],
    ['retry', '/tmp/recovered-retry.txt'],
    ['reconnect', '/tmp/recovered-reconnect.txt'],
  ])('projects the final daemon path for a %s completion before send', async (completionPath, daemonPath) => {
    // The transport-level tests prove each completion mode returns an
    // attachment. This component-level seam proves every returned completion
    // (including STATUS_RECOVERY) is committed to the composer before Send
    // serializes it, rather than only updating the transient progress row.
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
      attachment: { id: `attachment-${completionPath}`, serverId: 'srv-1', daemonPath },
    });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: `completion-${completionPath}` })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = `send ${completionPath}`;
    fireEvent.input(input);
    fireEvent.paste(input, {
      clipboardData: { files: [new File(['x'], `${completionPath}.txt`, { type: 'text/plain' })], getData: () => '' },
    });

    await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));
    expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    expectSendPayload(ws, {
      sessionName: `completion-${completionPath}`,
      text: `#1:(${daemonPath}) send ${completionPath}`,
    });
  });

  describe('a committed upload is never reported as failed by post-transfer bookkeeping', () => {
    function renderForUpload(name: string) {
      directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = 'keep this text';
      fireEvent.input(input);
      return { ws, input };
    }

    it('still attaches the file when sessionStorage refuses the attachment draft write', async () => {
      directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
        attachment: { id: 'attachment-quota', serverId: 'srv-1', daemonPath: '/tmp/quota-proof.txt' },
      });
      const realSetItem = Storage.prototype.setItem;
      // Only the attachment draft key fails, like a full/restricted store;
      // unrelated writes (text draft) keep working.
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
        if (key.startsWith('rcc_draft_attachments_')) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        return realSetItem.call(this, key, value);
      });
      try {
        const { ws, input } = renderForUpload('storage-quota-session');
        fireEvent.paste(input, {
          clipboardData: { files: [new File(['x'], 'quota-proof.txt', { type: 'text/plain' })], getData: () => '' },
        });
        await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));
        expect(screen.queryByText('upload_failed')).toBeNull();
        expect(screen.queryByTestId('composer-upload-row')).toBeNull();
        expect(input.textContent).toBe('keep this text');
        fireEvent.click(screen.getByRole('button', { name: /send/i }));
        expectSendPayload(ws, {
          sessionName: 'storage-quota-session',
          text: '#1:(/tmp/quota-proof.txt) keep this text',
        });
      } finally {
        setItem.mockRestore();
      }
    });

    it('still attaches an image when the preview object URL cannot be created', async () => {
      directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
        attachment: { id: 'attachment-preview', serverId: 'srv-1', daemonPath: '/tmp/preview-proof.png' },
      });
      const original = URL.createObjectURL;
      URL.createObjectURL = vi.fn(() => { throw new Error('createObjectURL unavailable'); }) as typeof URL.createObjectURL;
      try {
        const { input } = renderForUpload('preview-failure-session');
        fireEvent.paste(input, {
          clipboardData: { files: [new File(['x'], 'preview-proof.png', { type: 'image/png' })], getData: () => '' },
        });
        await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));
        expect(screen.queryByText('upload_failed')).toBeNull();
        expect(screen.queryByTestId('composer-upload-row')).toBeNull();
      } finally {
        URL.createObjectURL = original;
      }
    });
  });

  it('does not send text-only when a completed transfer has no daemon path', async () => {
    // A malformed completion must fail closed just like a transport failure.
    // This covers recovery/fallback adapters returning an incomplete
    // attachment object: the visible failure keeps the composer text intact
    // instead of allowing Send to serialize an empty attachment list.
    uploadFileMock.mockResolvedValue({ attachment: {} });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'missing-path-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'keep this text';
    fireEvent.input(input);
    fireEvent.paste(input, {
      clipboardData: { files: [new File(['x'], 'missing-path.txt', { type: 'text/plain' })], getData: () => '' },
    });

    const retryButton = await screen.findByRole('button', { name: 'retry: missing-path.txt' });
    const failedRow = retryButton.closest('[data-testid="composer-upload-row"]') as HTMLElement;
    expect(failedRow).toBeTruthy();
    expect(within(failedRow).getByRole('button', { name: 'retry: missing-path.txt' })).toBeTruthy();
    expect(input.textContent).toBe('keep this text');
    expect(screen.getAllByText('upload_failed').length).toBeGreaterThan(0);
    expect(gatherSendCalls(ws)).toHaveLength(0);
  });

  it('maps DirectFileTransferFailure insufficient_capacity to the capacity UI error (not upload_failed)', async () => {
    // Causal: daemon/direct ENOSPC now surfaces as DirectFileTransferFailure.code=
    // insufficient_capacity. Composer must show the dedicated capacity string so
    // disk-full is not disguised as a generic upload_failed.
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockRejectedValueOnce(
      new DirectFileTransferFailure(DIRECT_FILE_TRANSFER_ERROR.INSUFFICIENT_CAPACITY, false),
    );
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'capacity-direct-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        files: [new File(['x'], 'full-disk.bin', { type: 'application/octet-stream' })],
        getData: () => '',
      },
    });

    await waitFor(() => {
      expect(screen.getAllByText('insufficient_capacity').length).toBeGreaterThan(0);
    });
    expect(screen.queryByText('upload_failed')).toBeNull();
    expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);
  });

  it('maps legacy ENOSPC / API 507 body text to the capacity UI error', async () => {
    // Old clients and HTTP relay still deliver ENOSPC as plain Error message text.
    uploadFileMock.mockRejectedValueOnce(new Error('API 507: insufficient_capacity'));
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'capacity-legacy-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        files: [new File(['x'], 'legacy-enospc.txt', { type: 'text/plain' })],
        getData: () => '',
      },
    });

    await waitFor(() => {
      expect(screen.getAllByText('insufficient_capacity').length).toBeGreaterThan(0);
    });
    expect(screen.queryByText('upload_failed')).toBeNull();
  });

  it('deletes the daemon upload when the existing attachment x is clicked without confirmation', async () => {
    uploadFileMock.mockResolvedValue({
      attachment: {
        id: 'abc123.txt',
        serverId: 'srv-1',
        daemonPath: '/tmp/abc123.txt',
      },
    });
    const confirmSpy = vi.spyOn(window, 'confirm');
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        files: [new File(['done'], 'done.txt', { type: 'text/plain' })],
        getData: () => '',
      },
    });
    await waitFor(() => expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('done.txt'));

    fireEvent.click(document.querySelector('.attachment-badge-remove') as HTMLButtonElement);

    await waitFor(() => expect(deleteAttachmentMock).toHaveBeenCalledWith('srv-1', 'abc123.txt'));
    await waitFor(() => expect(document.querySelector('.attachment-badge')).toBeNull());
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('keeps the completed attachment and draft when daemon deletion fails', async () => {
    uploadFileMock.mockResolvedValue({
      attachment: {
        id: 'keep-on-failure.txt',
        serverId: 'srv-1',
        daemonPath: '/tmp/keep-on-failure.txt',
      },
    });
    deleteAttachmentMock.mockRejectedValueOnce(new Error('delete failed'));
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        files: [new File(['keep'], 'keep.txt', { type: 'text/plain' })],
        getData: () => '',
      },
    });
    await waitFor(() => expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('keep.txt'));
    const draftKey = 'rcc_draft_attachments_srv-1:session:my-session';
    await waitFor(() => expect(sessionStorage.getItem(draftKey)).toContain('keep-on-failure.txt'));
    const savedDraft = sessionStorage.getItem(draftKey);

    fireEvent.click(document.querySelector('.attachment-badge-remove') as HTMLButtonElement);

    await waitFor(() => expect(deleteAttachmentMock).toHaveBeenCalledWith('srv-1', 'keep-on-failure.txt'));
    expect(await screen.findByText('Could not delete the uploaded file')).toBeTruthy();
    expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('keep.txt');
    expect(sessionStorage.getItem(draftKey)).toBe(savedDraft);
  });

  it('R3 v2 PR-ρ — removing a middle attachment renumbers the remaining tags consecutively', async () => {
    let nextDaemonPath = '/tmp/x1.png';
    uploadFileMock.mockImplementation(async () => ({ attachment: { daemonPath: nextDaemonPath } }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();

    // Upload three files via paste → #1, #2, #3.
    for (const [i, name] of [[0, 'a.png'], [1, 'b.png'], [2, 'c.png']] as const) {
      nextDaemonPath = `/tmp/x${i + 1}.png`;
      fireEvent.paste(input, {
        clipboardData: {
          files: [new File([name], name)],
          getData: () => '',
        },
      });
      await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(i + 1));
    }
    await waitFor(() => expect(screen.getByTestId('attachment-tag-3').textContent).toBe('#3'));

    // Remove the middle one (#2 → b.png) by clicking its remove button.
    const badges = document.querySelectorAll('.attachment-badge');
    expect(badges).toHaveLength(3);
    const middleRemove = badges[1].querySelector('.attachment-badge-remove') as HTMLButtonElement;
    fireEvent.click(middleRemove);

    // Survivors renumber: a.png → #1, c.png → #2.
    await waitFor(() => {
      const remaining = document.querySelectorAll('.attachment-badge');
      expect(remaining).toHaveLength(2);
      expect(remaining[0].querySelector('[data-testid="attachment-tag-1"]')?.textContent).toBe('#1');
      expect(remaining[0].querySelector('.attachment-badge-name')?.textContent).toBe('a.png');
      expect(remaining[1].querySelector('[data-testid="attachment-tag-2"]')?.textContent).toBe('#2');
      expect(remaining[1].querySelector('.attachment-badge-name')?.textContent).toBe('c.png');
    });
  });

  it('restores uploaded attachment badges when switching back to the same main session', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/persisted-attachment.txt' } });
    const ws = makeWs();
    const { rerender } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'session-a' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? 'x'.repeat(1300) : '',
      },
    });

    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toMatch(/^pasted-text-.*\.txt$/);
    });
    const badgeName = document.querySelector('.attachment-badge-name')?.textContent ?? '';

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'session-b' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    expect(document.querySelector('.attachment-badge-name')).toBeNull();

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'session-a' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toBe(badgeName);
    });
  });

  it('restores uploaded attachment badges when switching back to the same sub-session', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/persisted-sub-attachment.txt' } });
    const ws = makeWs();
    const { rerender } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_sub-1' })}
        subSessionId="sub-1"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? 'x'.repeat(1300) : '',
      },
    });

    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toMatch(/^pasted-text-.*\.txt$/);
    });
    const badgeName = document.querySelector('.attachment-badge-name')?.textContent ?? '';

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_sub-2' })}
        subSessionId="sub-2"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    expect(document.querySelector('.attachment-badge-name')).toBeNull();

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_sub-1' })}
        subSessionId="sub-1"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toBe(badgeName);
    });
  });

  it('keeps an in-flight upload bound to its original composer when switching windows', async () => {
    let resolveUpload: ((value: { attachment: { daemonPath: string } }) => void) | null = null;
    uploadFileMock.mockImplementation(() => new Promise((resolve) => {
      resolveUpload = resolve;
    }));
    const ws = makeWs();
    const { rerender } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_upload-1' })}
        subSessionId="upload-1"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['large'], 'large.bin')],
        getData: () => '',
      },
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_upload-2' })}
        subSessionId="upload-2"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );
    expect(document.querySelector('.attachment-badge-name')).toBeNull();

    await act(async () => {
      resolveUpload?.({ attachment: { daemonPath: '/tmp/large.bin' } });
    });

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_upload-1' })}
        subSessionId="upload-1"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('large.bin');
    });
  });

  it('does not clear stored attachments when another control surface mounts for the same sub-session', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/shared-sub-attachment.txt' } });
    const ws = makeWs();
    const first = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_shared' })}
        subSessionId="sub-shared"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = within(first.container).getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? 'x'.repeat(1300) : '',
      },
    });

    await waitFor(() => {
      expect(first.container.querySelector('.attachment-badge-name')?.textContent).toMatch(/^pasted-text-.*\.txt$/);
    });
    const badgeName = first.container.querySelector('.attachment-badge-name')?.textContent ?? '';

    const second = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_shared' })}
        subSessionId="sub-shared"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(second.container.querySelector('.attachment-badge-name')?.textContent).toBe(badgeName);
    });
    expect(first.container.querySelector('.attachment-badge-name')?.textContent).toBe(badgeName);
  });

  it('blocks oversized plain-text paste when upload context is unavailable', async () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? 'y'.repeat(13000) : '',
      },
    });

    expect(uploadFileMock).not.toHaveBeenCalled();
    expect(execCommandMock).not.toHaveBeenCalled();
    expect(input.textContent).toBe('');
    expect(await screen.findByText('Paste is too large for inline input here. Upload it as a file instead.')).toBeDefined();
  });

  it('uses the shared 2GB upload limit for user-facing size calculations', () => {
    expect(FILE_TRANSFER_LIMITS.MAX_FILE_SIZE).toBe(2 * 1024 * 1024 * 1024);
    expect(Math.round(FILE_TRANSFER_LIMITS.MAX_FILE_SIZE / (1024 * 1024))).toBe(2048);
  });

  // TODO: fix — file upload mock doesn't trigger state update in jsdom
  describe.skip('attachment badges', () => {
    it('shows badge after file upload', async () => {
      uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/test.txt' } });
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession()}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['hello'], 'test.txt', { type: 'text/plain' });
      Object.defineProperty(fileInput, 'files', { value: [file] });
      fireEvent.change(fileInput);
      // Wait for async upload
      await vi.waitFor(() => {
        expect(screen.getByText('test.txt')).toBeDefined();
      });
      // Badge should exist
      expect(document.querySelector('.attachment-badge')).toBeTruthy();
    });

    it('removes badge when × is clicked', async () => {
      uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/remove-me.txt' } });
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession()}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['data'], 'remove-me.txt', { type: 'text/plain' });
      Object.defineProperty(fileInput, 'files', { value: [file] });
      fireEvent.change(fileInput);
      await vi.waitFor(() => {
        expect(screen.getByText('remove-me.txt')).toBeDefined();
      });
      // Click × to remove
      const removeBtn = document.querySelector('.attachment-badge-remove') as HTMLButtonElement;
      fireEvent.click(removeBtn);
      expect(document.querySelector('.attachment-badge')).toBeNull();
    });

    it('prepends @path references on send', async () => {
      uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/data.csv' } });
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session' })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      // Upload file
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['csv'], 'data.csv', { type: 'text/csv' });
      Object.defineProperty(fileInput, 'files', { value: [file] });
      fireEvent.change(fileInput);
      await vi.waitFor(() => {
        expect(screen.getByText('data.csv')).toBeDefined();
      });
      // Type message
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = 'analyze this';
      fireEvent.input(input);
      // Send
      fireEvent.click(screen.getByRole('button', { name: /send/i }));
      expectSendPayload(ws, {
        sessionName: 'my-session',
        text: '@/tmp/data.csv analyze this',
      });
    });

    it('send enabled with attachment but no text', async () => {
      uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/file.txt' } });
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession()}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['x'], 'file.txt', { type: 'text/plain' });
      Object.defineProperty(fileInput, 'files', { value: [file] });
      fireEvent.change(fileInput);
      await vi.waitFor(() => {
        expect(screen.getByText('file.txt')).toBeDefined();
      });
      const sendBtn = screen.getByRole('button', { name: /send/i }) as HTMLButtonElement;
      expect(sendBtn.disabled).toBe(false);
    });

    it('clears badges after send', async () => {
      uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/gone.txt' } });
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession()}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['x'], 'gone.txt', { type: 'text/plain' });
      Object.defineProperty(fileInput, 'files', { value: [file] });
      fireEvent.change(fileInput);
      await vi.waitFor(() => {
        expect(screen.getByText('gone.txt')).toBeDefined();
      });
      // Send (with attachment only, no text)
      fireEvent.click(screen.getByRole('button', { name: /send/i }));
      expect(document.querySelector('.attachment-badge')).toBeNull();
    });

    it('sends a full P2P command immediately for one @-picked target', () => {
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
      expect(sent).toMatchObject({ sessionName: 'deck_my-project_brain' });
      expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_w1');
      expect(sent.text).toContain('User task to delegate:\nplease review');
      expect(sent).not.toHaveProperty('delegateTarget');
      expect(screen.queryByText('title')).toBeNull();

      getSelectionSpy.mockRestore();
    });

    it('sends a full P2P command immediately for handwritten single-agent @@ targets', () => {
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
      input.textContent = '@@w1(audit) please review';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /send/i }));

      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
        sessionName: 'deck_my-project_brain',
        text: 'please review',
        p2pAtTargets: [
          { session: 'deck_sub_w1', mode: 'audit' },
        ],
      }));
      expect(screen.queryByText('title')).toBeNull();
    });

    it('does not show any warning for @@all', () => {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={mainSession}
          quickData={makeQuickData() as any}
          sessions={[mainSession]}
          subSessions={[
            { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
            { sessionName: 'deck_sub_w2', type: 'gemini', label: 'w2', state: 'idle', parentSession: 'deck_my-project_brain' },
          ]}
        />,
      );
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = '@@all(audit) please review';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /send/i }));

      expect(screen.queryByText('title')).toBeNull();
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
        sessionName: 'deck_my-project_brain',
        text: 'please review',
      }));
    });
  });


  it('shows the same transport controls for sub-sessions as main sessions', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-sub',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          effort: 'high',
          state: 'running',
          quotaLabel: '5h 11% 2h03m 4/6 14:40 · 7d 50% 1d04h 4/8 15:48',
        })}
        quickData={makeQuickData() as any}
        onSubStop={vi.fn()}
        onSubRestart={vi.fn()}
        onSubNew={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: /^Stop$/ })).toBeDefined();
    expect(screen.getByTitle('actions')).toBeDefined();
    expect(screen.getByRole('button', { name: /^high$/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /^default$/i })).toBeDefined();
  });


  // ── dedicated-execution-clone-sessions: generic launcher moved to footer ─────
  describe('generic execution-clone launcher placement', () => {
    it('does not render the old input-side 🤖 execution dropdown', async () => {
      getUserPrefMock.mockResolvedValue(null);
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession({ name: 'deck_proj_brain', role: 'brain' })}
          quickData={makeQuickData() as any}
          serverId="srv-exec"
          subSessions={[] as any}
        />,
      );
      await flushAsync();
      expect(screen.queryByLabelText('execution_session')).toBeNull();
      expect(screen.queryByTestId('exec-menu-use-configured')).toBeNull();
      expect(screen.queryByTestId('exec-menu-set-session')).toBeNull();
    });
  });

  it.each([
    ['participant', 'participant', true],
    ['viewer', 'viewer', false],
  ] as const)('offers queue append to a share %s: %s', (_label, effectiveRole, expected) => {
    // Appending steers already-queued text into the running turn. A
    // participant may do it (the bridge forwards it); a viewer cannot dispatch
    // anything, so offering the control would only produce a rollback and a
    // raw denial code.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          sharedState: { effectiveRole, status: 'active' },
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'queued while shared' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );
    const appendButtons = screen.queryAllByRole('button', { name: 'transport_queue_append' });
    expect(appendButtons.length > 0).toBe(expected);
  });

  it('does not crash when sessionStorage is full while the draft is saved on unmount', () => {
    const quota = () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    };
    const view = render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'quota-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox');
    input.textContent = 'a draft that must survive a full store';
    fireEvent.input(input);
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(quota);
    try {
      // The draft is saved from an effect cleanup; a raw setItem there threw
      // "Failed to execute 'setItem' on 'Storage' ... exceeded the quota" and
      // took the whole component down (the error boundary's "retry" card).
      expect(() => view.unmount()).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps <=3 attachments uncollapsed without a toggle (negative control)', async () => {
    let seq = 0;
    uploadFileMock.mockImplementation(async () => ({
      attachment: { daemonPath: `/tmp/att-${++seq}.png`, id: `id-${seq}` },
    }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'att-threshold-neg' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    for (const name of ['one.png', 'two.png', 'three.png']) {
      fireEvent.paste(input, {
        clipboardData: { files: [new File([name], name)], getData: () => '' },
      });
    }
    await waitFor(() => expect(document.querySelectorAll('.attachment-badge-name')).toHaveLength(3));
    expect(document.querySelector('.attachment-badge-toggle')).toBeNull();
    expect(screen.queryByRole('button', { name: /Show all/ })).toBeNull();
  });

  it('collapses >3 attachments (15 images) by default, toggles expand/collapse, and resets on remove/send', async () => {
    let seq = 0;
    uploadFileMock.mockImplementation(async () => ({
      attachment: { daemonPath: `/tmp/shot-${++seq}.png`, id: `id-${seq}` },
    }));
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'att-collapse-15' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
        quotes={['quote-1']}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();

    const files = Array.from({ length: 15 }, (_, idx) => new File([`img-${idx + 1}`], `img-${idx + 1}.png`));
    fireEvent.paste(input, {
      clipboardData: { files, getData: () => '' },
    });

    await waitFor(() => {
      const toggle = document.querySelector('.attachment-badge-toggle') as HTMLButtonElement | null;
      expect(toggle).toBeTruthy();
      expect(toggle?.textContent).toBe('+13 more');
    });

    // Collapsed view renders first 2 attachment badges + 1 toggle pill (+ 1 unaffected quote badge)
    const badgeList = document.querySelector('.attachment-badges-list')!;
    expect(badgeList.classList.contains('is-expanded')).toBe(false);
    expect(badgeList.querySelectorAll('.attachment-badge-name')).toHaveLength(2);
    expect(badgeList.querySelectorAll('.attachment-badge-name')[0]?.textContent).toBe('img-1.png');
    expect(badgeList.querySelectorAll('.attachment-badge-name')[1]?.textContent).toBe('img-2.png');
    expect(document.querySelectorAll('.quote-badge')).toHaveLength(1);

    // Expanding shows all 15 badges and preserves composer focus
    const toggle = badgeList.querySelector('.attachment-badge-toggle') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('Show all 15 attachments');
    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    expect(fireEvent(toggle, mouseDown)).toBe(false);
    fireEvent.click(toggle);

    expect(badgeList.classList.contains('is-expanded')).toBe(true);
    expect(badgeList.querySelectorAll('.attachment-badge-name')).toHaveLength(15);
    expect(toggle.textContent).toBe('Show fewer');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe('Collapse 15 attachments');
    expect(document.activeElement).toBe(input);

    // Collapsing folds back cleanly to 2 + "+13 more"
    fireEvent.click(toggle);
    expect(badgeList.classList.contains('is-expanded')).toBe(false);
    expect(badgeList.querySelectorAll('.attachment-badge-name')).toHaveLength(2);
    expect(toggle.textContent).toBe('+13 more');

    // Sending clears attachments and resets expanded state for the next batch
    fireEvent.click(toggle);
    expect(badgeList.querySelectorAll('.attachment-badge-name')).toHaveLength(15);
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));
    await waitFor(() => expect(document.querySelector('.attachment-badges-list')).toBeNull());

    // Re-attaching >3 items after send starts collapsed again (expanded state did not linger)
    const nextFiles = Array.from({ length: 4 }, (_, idx) => new File([`next-${idx + 1}`], `next-${idx + 1}.png`));
    fireEvent.paste(input, {
      clipboardData: { files: nextFiles, getData: () => '' },
    });
    await waitFor(() => expect(document.querySelector('.attachment-badge-toggle')?.textContent).toBe('+2 more'));

    // Expand the 4 items, then remove one so count drops to 3 (<= threshold): toggle vanishes and state resets
    const nextToggle = document.querySelector('.attachment-badge-toggle') as HTMLButtonElement;
    fireEvent.click(nextToggle);
    expect(document.querySelectorAll('.attachment-badges-list .attachment-badge-name')).toHaveLength(4);
    const fourthRemove = document.querySelectorAll('.attachment-badges-list .attachment-badge-remove')[3] as HTMLButtonElement;
    fireEvent.click(fourthRemove);
    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-toggle')).toBeNull();
      expect(document.querySelectorAll('.attachment-badges-list .attachment-badge-name')).toHaveLength(3);
    });

    // Adding one more back to 4 starts collapsed again cleanly
    fireEvent.paste(input, {
      clipboardData: { files: [new File(['extra'], 'extra.png')], getData: () => '' },
    });
    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-toggle')?.textContent).toBe('+2 more');
      expect(document.querySelectorAll('.attachment-badges-list .attachment-badge-name')).toHaveLength(2);
    });
    view.unmount();
  });

  it('defines attachment collapse/expand translations across all 7 locales and bounds .attachment-badges height in CSS', () => {
    const webRoot = resolve(process.cwd().endsWith('/web') ? process.cwd() : resolve(process.cwd(), 'web'));
    for (const locale of SUPPORTED_LOCALES) {
      const messages = JSON.parse(readFileSync(resolve(webRoot, `src/i18n/locales/${locale}.json`), 'utf8')) as {
        upload?: Record<string, string>;
      };
      expect(messages.upload?.attachments_expand).toBeTruthy();
      expect(messages.upload?.attachments_expand).toContain('{{count}}');
      expect(messages.upload?.attachments_expand_title).toContain('{{total}}');
      expect(messages.upload?.attachments_collapse).toBeTruthy();
      expect(messages.upload?.attachments_collapse_title).toContain('{{total}}');
    }

    const css = readStylesheetWithImports(resolve(webRoot, 'src/styles.css'));
    expect(css).toMatch(/\.attachment-badges\s*\{[^}]*max-height:\s*112px[^}]*overflow-y:\s*auto/);
    expect(css).toMatch(/@media\s*\(max-width:\s*640px\)\s*\{\s*\.controls-composer-resize-edge[^}]*\}\s*\.attachment-badges\s*\{\s*max-height:\s*84px;\s*\}/);
    expect(css).toMatch(/@media\s*\(pointer:\s*coarse\)\s*\{\s*\.attachment-badges\s*\{\s*max-height:\s*84px;\s*\}\s*\}/);
    expect(css).toMatch(/\.subcard-input-area\s+\.attachment-badges\s*\{\s*max-height:\s*60px;/);
    expect(css).toMatch(/\.attachment-badge-toggle\s*\{/);
  });

  it('hides Quick Peer Audit, Supervision dropdown, and OpenSpec when hideWorkflowControls or subSessionId is set while keeping them on main sessions', () => {
    const ws = makeWs();
    const brainSession = makeTransportSession({
      name: 'deck_proj_brain',
      role: 'brain',
      agentType: 'claude-code-sdk',
      projectDir: '/repo',
      state: 'idle',
      transportConfig: { supervision: { mode: 'off' } },
    });

    // 1. Main session renders all 3 workflow toolbar buttons when eligible
    const mainView = render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        connected
        activeSession={brainSession}
        quickData={makeQuickData() as any}
      />,
    );
    expect(within(mainView.container).queryByTestId('peer-audit-icon')).toBeNull();
    expect(within(mainView.container).getByTestId('quick-skills-btn')).toBeTruthy();
    expect(mainView.container.querySelector('.shortcut-btn-auto')).toBeTruthy();
    expect(within(mainView.container).getByRole('button', { name: /openspec/i })).toBeTruthy();
    mainView.unmount();

    // 2. Mini-chat / compact float (`hideWorkflowControls`) hides workflow controls while keeping Skills, Model, Thinking, Voice, Send
    const miniView = render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        connected
        compact
        hideWorkflowControls
        activeSession={brainSession}
        quickData={makeQuickData() as any}
      />,
    );
    expect(miniView.container.querySelector('[data-testid="peer-audit-icon"]')).toBeNull();
    expect(miniView.container.querySelector('[data-testid="quick-skills-btn"]')).toBeTruthy();
    expect(miniView.container.querySelector('.shortcut-btn-auto')).toBeNull();
    expect(within(miniView.container).queryByRole('button', { name: /openspec/i })).toBeNull();
    expect(miniView.container.querySelector('button[title^="Model:"]')).toBeTruthy();
    expect(miniView.container.querySelector('.p2p-mode-btn')).toBeTruthy();
    expect(miniView.container.querySelector('button.btn.btn-primary')).toBeTruthy();
    miniView.unmount();

    // 3. Sub-session window (`subSessionId` + `hideWorkflowControls`) hides workflow controls while keeping Skills, Model, P2P, Send, and Stop
    const subView = render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        connected
        subSessionId="sub-1"
        hideWorkflowControls
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          role: 'brain',
          agentType: 'claude-code-sdk',
          projectDir: '/repo',
          state: 'idle',
          transportConfig: { supervision: { mode: 'off' } },
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(subView.container.querySelector('[data-testid="peer-audit-icon"]')).toBeNull();
    expect(subView.container.querySelector('[data-testid="quick-skills-btn"]')).toBeTruthy();
    expect(subView.container.querySelector('.shortcut-btn-auto')).toBeNull();
    expect(within(subView.container).queryByRole('button', { name: /openspec/i })).toBeNull();
    expect(subView.container.querySelector('button[title^="Model:"]')).toBeTruthy();
    expect(subView.container.querySelector('.p2p-mode-btn')).toBeTruthy();
    expect(subView.container.querySelector('button.btn.btn-primary')).toBeTruthy();
    expect(subView.container.querySelector('.shortcut-btn-stop')).toBeTruthy();
    subView.unmount();
  });

  it('routes normal sends through sendSessionCommandUrgent, falls back to HTTP when urgent write throws, and calls onSendFailed when HTTP rejects', async () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementationOnce(() => {
      throw new Error('WebSocket not connected');
    });
    let rejectHttp!: (err: Error) => void;
    sendSessionViaHttpMock.mockImplementationOnce(() => new Promise((_, reject) => { rejectHttp = reject; }));
    const onSend = vi.fn();
    const onSendFailed = vi.fn();

    render(
      <SessionControls
        ws={ws as any}
        serverId="srv-http-fail"
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
        onSendFailed={onSendFailed}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'http reject test';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'qwen-session',
      text: 'http reject test',
      commandId: expect.any(String),
    }));
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
      'srv-http-fail',
      expect.objectContaining({
        sessionName: 'qwen-session',
        text: 'http reject test',
        commandId: expect.any(String),
      }),
    );
    const commandId = onSend.mock.calls[0]?.[2]?.commandId;
    expect(commandId).toEqual(expect.any(String));

    // Transient 503 stays queued in reconnect outbox with exact commandId/scope/payload instead of calling onSendFailed.
    await act(async () => {
      rejectHttp(Object.assign(new Error('503 relay restarting'), { status: 503 }));
    });
    expect(onSendFailed).not.toHaveBeenCalled();
    const queuedAfter503 = getReconnectOutboxEntry(
      { serverId: 'srv-http-fail', sessionName: 'qwen-session' },
      commandId,
      ws as any,
    );
    expect(queuedAfter503).toEqual(expect.objectContaining({
      commandId,
      serverId: 'srv-http-fail',
      sessionName: 'qwen-session',
      text: 'http reject test',
    }));

    // Terminal HTTP 403 surfaces failure immediately via onSendFailed.
    resetReconnectOutboxForTests();
    ws.sendSessionCommandUrgent.mockImplementationOnce(() => {
      throw new Error('ws disconnected');
    });
    let rejectTerminalHttp!: (err: unknown) => void;
    sendSessionViaHttpMock.mockImplementationOnce(() => new Promise<void>((_, reject) => {
      rejectTerminalHttp = reject;
    }));
    const terminalInput = screen.getByRole('textbox') as HTMLDivElement;
    terminalInput.textContent = 'http terminal reject test';
    fireEvent.input(terminalInput);
    fireEvent.keyDown(terminalInput, { key: 'Enter', shiftKey: false });
    const terminalCommandId = onSend.mock.calls[1]?.[2]?.commandId;
    expect(terminalCommandId).toEqual(expect.any(String));
    await act(async () => {
      rejectTerminalHttp(Object.assign(new Error('403 forbidden'), { status: 403 }));
    });
    expect(onSendFailed).toHaveBeenCalledWith(terminalCommandId, '403 forbidden');
  });

  it('renders task-jump quote badge strictly from provenance, dismisses cleanly on ×, preserves identical-text manual quotes, and prepends then clears on send', async () => {
    const ws = makeWs();
    function TaskQuoteHarness({ initialManualQuotes = [] }: { initialManualQuotes?: string[] }) {
      const [quotes, setQuotes] = useState<string[]>(initialManualQuotes);
      const [taskQuote, setTaskQuote] = useState<string | null>('[关于任务「修复登录重试」]');
      const inputRef = useRef<HTMLDivElement>(null);
      return (
        <SessionControls
          ws={ws as any}
          connected
          serverId="srv-1"
          activeSession={makeSession({ name: 'deck_brain', state: 'idle' })}
          inputRef={inputRef}
          quickData={makeQuickData() as any}
          quotes={quotes}
          onRemoveQuote={(idx) => setQuotes((prev) => prev.filter((_, i) => i !== idx))}
          taskQuote={taskQuote}
          onRemoveTaskQuote={() => setTaskQuote(null)}
        />
      );
    }

    const view = render(<TaskQuoteHarness initialManualQuotes={['[关于任务「手动引用」]']} />);
    const badges = screen.getAllByTestId('composer-task-quote-badge');
    expect(badges).toHaveLength(1);
    const badge = badges[0]!;
    expect(badge.classList.contains('quote-badge')).toBe(true);
    expect(badge.classList.contains('task-quote-badge')).toBe(true);
    expect(badge.getAttribute('title')).toBe('[关于任务「修复登录重试」]');
    expect(badge.textContent).toContain('[关于任务「修复登录重试」]');
    expect(badge.textContent).not.toContain('tsk_');
    // Manual quote with identical bracket prefix stays a normal manual quote pill (❝, no task-quote-badge)
    expect(document.querySelectorAll('.quote-badge')).toHaveLength(2);
    expect(document.querySelectorAll('.quote-badge:not(.task-quote-badge)')).toHaveLength(1);

    // Type message and send -> carries both quotes and clears both badges
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '继续排查';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_brain',
      text: '> [关于任务「手动引用」]\n\n> [关于任务「修复登录重试」]\n\n继续排查',
    }));
    await waitFor(() => expect(screen.queryByTestId('composer-task-quote-badge')).toBeNull());
    expect(document.querySelectorAll('.quote-badge')).toHaveLength(0);
    view.unmount();

    // Clicking × on the task quote removes only the task quote badge while keeping the manual quote
    render(<TaskQuoteHarness initialManualQuotes={['[关于任务「手动引用」]']} />);
    const removeBtn = screen.getByTestId('composer-task-quote-badge').querySelector('.attachment-badge-remove') as HTMLButtonElement;
    fireEvent.click(removeBtn);
    expect(screen.queryByTestId('composer-task-quote-badge')).toBeNull();
    expect(document.querySelectorAll('.quote-badge')).toHaveLength(1);
  });

  it('renders two independent desktop upload buttons when r2RelayAvailable is true and preserves preferRelay=true vs direct upload', async () => {
    const { setServerR2RelayEnabled } = await import('../../src/r2-relay-preference.js');
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
      ok: true,
      attachment: { id: 'att-r2-btn', serverId: 'srv-r2', daemonPath: '/tmp/r2.txt' },
    });

    try {
      setServerR2RelayEnabled(false);
      const { container, rerender } = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-r2"
          activeSession={makeSession({ name: 'r2-session' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      expect(screen.queryByTestId('composer-r2-upload-btn')).toBeNull();
      expect(screen.queryByTestId('composer-r2-upload-input')).toBeNull();

      // Direct mode opens file picker immediately without a menu.
      const normalInputDirect = container.querySelector('input[type="file"]') as HTMLInputElement;
      const directClickSpy = vi.spyOn(normalInputDirect, 'click');
      fireEvent.click(screen.getByTitle('upload_file'));
      expect(directClickSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        setServerR2RelayEnabled(true);
      });

      // Desktop layout splits into two direct trigger buttons with no + menu trigger.
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      const splitWrap = container.querySelector('.composer-upload-menu-anchor.composer-upload-split');
      expect(splitWrap).toBeTruthy();
      const directBtn = screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement;
      const r2Btn = screen.getByTestId('composer-r2-upload-btn') as HTMLButtonElement;
      expect(directBtn.textContent).toContain('📎');
      expect(directBtn.getAttribute('aria-label')).toBe('choice_direct_btn');
      expect(directBtn.getAttribute('title')).toBe('choice_direct_btn');
      expect(r2Btn.querySelector('svg.composer-upload-relay-icon')).toBeTruthy();
      expect(r2Btn.textContent ?? '').not.toMatch(/R2/i);
      expect(r2Btn.getAttribute('aria-label')).toBeTruthy();
      expect(r2Btn.getAttribute('title')).toBe(r2Btn.getAttribute('aria-label'));

      // Right-clicking either button without an active default must not open a custom menu or block contextmenu.
      const noDefaultCtxDirect = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      directBtn.dispatchEvent(noDefaultCtxDirect);
      expect(noDefaultCtxDirect.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      const noDefaultCtxRelay = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      r2Btn.dispatchEvent(noDefaultCtxRelay);
      expect(noDefaultCtxRelay.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      // Clicking Relay button opens relay file picker directly and sends preferRelay=true.
      const r2Input = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      const r2ClickSpy = vi.spyOn(r2Input, 'click');
      fireEvent.click(r2Btn);
      expect(r2ClickSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      const file = new File(['r2-content'], 'relay.txt', { type: 'text/plain' });
      Object.defineProperty(r2Input, 'files', { configurable: true, value: [file] });
      await act(async () => {
        fireEvent(r2Input, new Event('change', { bubbles: true }));
      });

      await waitFor(() => {
        expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledWith(expect.objectContaining({
          serverId: 'srv-r2',
          file,
          preferRelay: true,
        }));
      });

      // Clicking Direct button opens direct file picker directly and omits preferRelay.
      directFileTransferMocks.uploadFileWithDirectFallback.mockClear();
      const normalInput = container.querySelector('input[type="file"]:not([data-testid="composer-r2-upload-input"])') as HTMLInputElement;
      const normalClickSpy = vi.spyOn(normalInput, 'click');
      fireEvent.click(directBtn);
      expect(normalClickSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      const normalFile = new File(['direct-content'], 'direct.txt', { type: 'text/plain' });
      Object.defineProperty(normalInput, 'files', { configurable: true, value: [normalFile] });
      await act(async () => {
        fireEvent(normalInput, new Event('change', { bubbles: true }));
      });

      await waitFor(() => {
        expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);
      });
      expect(directFileTransferMocks.uploadFileWithDirectFallback.mock.calls[0]![0]).not.toHaveProperty('preferRelay', true);

      // Compact mode keeps both split buttons enabled when session is writable, and inputDisabled disables both buttons.
      rerender(
        <SessionControls
          ws={makeWs() as any}
          connected={true}
          serverId="srv-r2"
          activeSession={makeSession({ name: 'r2-session' })}
          quickData={makeQuickData() as any}
          compact
        />,
      );
      expect((screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement).disabled).toBe(false);
      expect((screen.getByTestId('composer-r2-upload-btn') as HTMLButtonElement).disabled).toBe(false);

      rerender(
        <SessionControls
          ws={makeWs() as any}
          connected={true}
          serverId="srv-r2"
          activeSession={null}
          quickData={makeQuickData() as any}
          compact
        />,
      );
      expect((screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByTestId('composer-r2-upload-btn') as HTMLButtonElement).disabled).toBe(true);
    } finally {
      directFileTransferMocks.useUploadFileWithDirectFallbackMock = false;
      setServerR2RelayEnabled(false);
    }
  });

  it('renders split Direct and Relay upload triggers on mobile when R2 is enabled, stacks them vertically on multiline transport, keeps single column on multiline process, and preserves single trigger when R2 is disabled', async () => {
    const { setServerR2RelayEnabled } = await import('../../src/r2-relay-preference.js');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
      ok: true,
      attachment: { id: 'att-mob', serverId: 'srv-mob', daemonPath: '/tmp/mob.txt' },
    });

    try {
      setServerR2RelayEnabled(true);
      const ws = makeWs();
      const { container, rerender } = render(
        <SessionControls
          ws={ws as any}
          serverId="srv-mob"
          activeSession={makeSession({ name: 'mob-r2', runtimeType: 'transport' })}
          quickData={makeQuickData() as any}
        />,
      );

      // Single-line embedded unfocused empty: voice + paste + split(direct, relay) => 4 trailing slots (Send hidden while empty)
      const input = screen.getByRole('textbox') as HTMLDivElement;
      const trailing = container.querySelector('.controls-composer-trailing-actions');
      expect(trailing).toBeTruthy();
      expect(trailing!.classList.contains('controls-composer-trailing-reserve-send')).toBe(false);
      expect(trailing!.querySelector('.composer-upload-split')).toBeTruthy();
      expect(trailing!.querySelector('.btn-paste-embedded')).toBeTruthy();
      expect(trailing!.querySelector('.btn-send-embedded-compact')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.getByTestId('composer-upload-direct-btn')).toBeTruthy();
      expect(screen.getByTestId('composer-r2-upload-btn')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);
      expect(container.textContent ?? '').not.toContain('R2↑');

      // Focusing single-line empty composer keeps 4 trailing slots
      fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
      expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);

      // Direct & Relay single-line clicks route to their respective file inputs cleanly
      const directInput = container.querySelector('input[type="file"]:not([data-testid])') as HTMLInputElement;
      const directClickSpy = vi.spyOn(directInput, 'click').mockImplementation(() => {});
      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      expect(directClickSpy).toHaveBeenCalledTimes(1);

      const r2Input = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      const r2ClickSpy = vi.spyOn(r2Input, 'click').mockImplementation(() => {});
      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      expect(r2ClickSpy).toHaveBeenCalledTimes(1);

      // Multiline stacked mode (transport): moves .composer-upload-split into .composer-mobile-side-actions with stacked buttons
      Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
      Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
      input.textContent = 'multiline text';
      fireEvent.input(input);

      expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
      const sideActions = container.querySelector('.composer-mobile-side-actions');
      expect(sideActions).toBeTruthy();
      expect(sideActions!.querySelector('.composer-upload-split')).toBeTruthy();
      expect(sideActions!.querySelector('.composer-upload-split [data-testid="composer-upload-direct-btn"]')?.className).toContain('btn-attachment-mobile-stacked');
      expect(sideActions!.querySelector('.composer-upload-split [data-testid="composer-r2-upload-btn"]')?.className).toContain('btn-attachment-mobile-stacked');
      expect(sideActions!.querySelector('.composer-delivery-mode-mobile')).toBeTruthy();
      expect(container.querySelector('.controls-composer-trailing-actions .composer-upload-split')).toBeNull();

      // Clicking stacked Relay button selects file with preferRelay: true; Direct omits preferRelay
      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      expect(r2ClickSpy).toHaveBeenCalledTimes(2);
      Object.defineProperty(r2Input, 'files', { configurable: true, value: [new File(['relay'], 'relay.txt')] });
      await act(async () => {
        fireEvent(r2Input, new Event('change', { bubbles: true }));
      });
      await waitFor(() => {
        expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenLastCalledWith(
          expect.objectContaining({ preferRelay: true }),
        );
      });

      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      expect(directClickSpy).toHaveBeenCalledTimes(2);
      Object.defineProperty(directInput, 'files', { configurable: true, value: [new File(['direct'], 'direct.txt')] });
      await act(async () => {
        fireEvent(directInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => {
        expect(directFileTransferMocks.uploadFileWithDirectFallback.mock.calls.at(-1)?.[0]).not.toHaveProperty('preferRelay', true);
      });

      // Multiline process session: keeps .composer-upload-split inside trailing actions with vertical single-column slot count (4 with voice + paste + send)
      rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-mob"
          activeSession={makeSession({ name: 'mob-r2-proc', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
      expect(container.querySelector('.composer-mobile-side-actions')).toBeNull();
      expect(container.querySelector('.controls-composer-trailing-actions .composer-upload-split')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);

      // Expanded mobile composer restores horizontal slot count (5 with voice + paste + split + send)
      fireEvent.click(container.querySelector('.btn-input-expand-floating') as HTMLElement);
      expect(container.querySelector('.controls-composer-mobile-expanded .composer-upload-split')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-5')).toBe(true);

      // When r2RelayAvailable is false, mobile falls back cleanly to a single direct upload trigger, and restores split buttons reactively when enabled later
      await act(async () => {
        setServerR2RelayEnabled(false);
      });
      rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-mob"
          activeSession={makeSession({ name: 'mob-no-r2', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-r2-upload-btn')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(container.querySelector('.btn-attachment-embedded')).toBeTruthy();

      await act(async () => {
        setServerR2RelayEnabled(true);
      });
      expect(screen.getByTestId('composer-upload-direct-btn')).toBeTruthy();
      expect(screen.getByTestId('composer-r2-upload-btn')).toBeTruthy();
    } finally {
      directFileTransferMocks.useUploadFileWithDirectFallbackMock = false;
      setServerR2RelayEnabled(false);
    }
  });

  it('matches iOS split upload buttons, trailing padding slots, empty send visibility, multiline/expanded layouts, and non-R2 fallback on Android', async () => {
    const { setServerR2RelayEnabled } = await import('../../src/r2-relay-preference.js');
    const prevInnerWidth = window.innerWidth;
    const prevCapacitor = (globalThis as Record<string, unknown>).Capacitor;
    const prevUaDesc = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
    };
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
    });
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
      ok: true,
      attachment: { id: 'att-and', serverId: 'srv-and', daemonPath: '/tmp/and.txt' },
    });

    try {
      setServerR2RelayEnabled(true);
      const ws = makeWs();
      const { container, rerender } = render(
        <SessionControls
          ws={ws as any}
          serverId="srv-and"
          activeSession={makeSession({ name: 'android-r2', runtimeType: 'transport' })}
          quickData={makeQuickData() as any}
        />,
      );

      // Single-line empty composer on Android mirrors iOS: voice + paste + split(direct, relay) => 4 trailing slots, Send hidden
      const input = screen.getByRole('textbox') as HTMLDivElement;
      const trailing = container.querySelector('.controls-composer-trailing-actions');
      expect(trailing).toBeTruthy();
      expect(trailing!.querySelector('.composer-upload-split')).toBeTruthy();
      expect(trailing!.querySelector('.btn-paste-embedded')).toBeTruthy();
      expect(trailing!.querySelector('.btn-send-embedded-compact')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.getByTestId('composer-upload-direct-btn')).toBeTruthy();
      expect(screen.getByTestId('composer-r2-upload-btn')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);

      // Typing content reveals embedded Send and reserves 5 trailing slots
      input.textContent = 'hello';
      fireEvent.input(input);
      expect(trailing!.querySelector('.btn-send-embedded-compact')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-5')).toBe(true);

      // Clicking Direct opens the 3-item Direct media menu (Take photo, Photo library, Choose files);
      // clicking Relay opens the 3-item Relay media menu; each route respects the chosen transport.
      const androidDirectInput = screen.getByTestId('composer-android-file-upload-input') as HTMLInputElement;
      const cameraInput = screen.getByTestId('composer-camera-upload-input') as HTMLInputElement;
      const galleryInput = screen.getByTestId('composer-gallery-upload-input') as HTMLInputElement;
      expect(cameraInput.getAttribute('accept')).toBe('image/*');
      expect(cameraInput.getAttribute('capture')).toBe('environment');
      expect(galleryInput.getAttribute('accept')).toBe('image/*,video/*');
      expect(galleryInput.multiple).toBe(true);

      const directSpy = vi.spyOn(androidDirectInput, 'click').mockImplementation(() => {});
      const cameraSpy = vi.spyOn(cameraInput, 'click').mockImplementation(() => {});
      const gallerySpy = vi.spyOn(galleryInput, 'click').mockImplementation(() => {});

      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      const directMenu = screen.getByTestId('composer-upload-menu');
      expect(directMenu.getAttribute('data-upload-transport')).toBe('direct');
      expect(screen.getByTestId('composer-upload-camera-btn')).toBeTruthy();
      expect(screen.getByTestId('composer-upload-gallery-btn')).toBeTruthy();
      expect(screen.getByTestId('composer-upload-files-btn')).toBeTruthy();
      fireEvent.click(screen.getByTestId('composer-upload-files-btn'));
      expect(directSpy).toHaveBeenCalledTimes(1);
      Object.defineProperty(androidDirectInput, 'files', { configurable: true, value: [new File(['d'], 'and-direct.txt')] });
      await act(async () => {
        fireEvent(androidDirectInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
      expect(directFileTransferMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).not.toHaveProperty('preferRelay', true);

      // Direct -> Take photo routes direct
      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      fireEvent.click(screen.getByTestId('composer-upload-camera-btn'));
      expect(cameraSpy).toHaveBeenCalledTimes(1);
      Object.defineProperty(cameraInput, 'files', { configurable: true, value: [new File(['c'], 'cam-direct.jpg', { type: 'image/jpeg' })] });
      await act(async () => {
        fireEvent(cameraInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
      expect(directFileTransferMocks.uploadFileWithDirectFallback.mock.calls[1]?.[0]).not.toHaveProperty('preferRelay', true);

      const relayInput = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      const relaySpy = vi.spyOn(relayInput, 'click').mockImplementation(() => {});
      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      const relayMenu = screen.getByTestId('composer-upload-menu');
      expect(relayMenu.getAttribute('data-upload-transport')).toBe('r2_relay');
      fireEvent.click(screen.getByTestId('composer-upload-files-btn'));
      expect(relaySpy).toHaveBeenCalledTimes(1);
      Object.defineProperty(relayInput, 'files', { configurable: true, value: [new File(['r'], 'and-relay.txt')] });
      await act(async () => {
        fireEvent(relayInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(3));
      expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenLastCalledWith(
        expect.objectContaining({ serverId: 'srv-and', preferRelay: true }),
      );

      // Relay -> Photo library routes via relay (preferRelay: true)
      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      fireEvent.click(screen.getByTestId('composer-upload-gallery-btn'));
      expect(gallerySpy).toHaveBeenCalledTimes(1);
      Object.defineProperty(galleryInput, 'files', { configurable: true, value: [new File(['g'], 'gal-relay.jpg', { type: 'image/jpeg' })] });
      await act(async () => {
        fireEvent(galleryInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(4));
      expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenLastCalledWith(
        expect.objectContaining({ serverId: 'srv-and', preferRelay: true }),
      );

      // Multiline stacked transport moves .composer-upload-split to .composer-mobile-side-actions
      Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
      Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
      fireEvent.input(input);
      expect(container.querySelector('.controls-mobile-multiline .composer-mobile-side-actions .composer-upload-split')).toBeTruthy();

      // Multiline process keeps split buttons vertical inside trailing actions (4 slots with voice + paste + send)
      rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-and"
          activeSession={makeSession({ name: 'android-r2-proc', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(container.querySelector('.controls-composer-trailing-actions .composer-upload-split')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);

      // Expanded mobile composer restores 5-slot split layout
      fireEvent.click(container.querySelector('.btn-input-expand-floating') as HTMLElement);
      expect(container.querySelector('.controls-composer-mobile-expanded .composer-upload-split')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-5')).toBe(true);

      // Fallback when R2 is disabled renders 1 direct upload button (no + menu) with Take photo / Photo library / Choose files routed direct
      setServerR2RelayEnabled(false);
      rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-and"
          activeSession={makeSession({ name: 'android-no-r2', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-r2-upload-btn')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      const singleBtn = container.querySelector('.btn-attachment-embedded') as HTMLButtonElement;
      expect(singleBtn).toBeTruthy();
      fireEvent.click(singleBtn);
      expect(screen.getByTestId('composer-upload-menu').getAttribute('data-upload-transport')).toBe('direct');
      fireEvent.click(screen.getByTestId('composer-upload-files-btn'));
      expect(directSpy).toHaveBeenCalledTimes(2);
      fireEvent.click(singleBtn);
      fireEvent.click(screen.getByTestId('composer-upload-camera-btn'));
      expect(cameraSpy).toHaveBeenCalledTimes(2);
      Object.defineProperty(cameraInput, 'files', { configurable: true, value: [new File(['c2'], 'cam-no-r2.jpg', { type: 'image/jpeg' })] });
      await act(async () => {
        fireEvent(cameraInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(5));
      expect(directFileTransferMocks.uploadFileWithDirectFallback.mock.calls[4]?.[0]).not.toHaveProperty('preferRelay', true);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevInnerWidth });
      if (prevUaDesc) Object.defineProperty(window.navigator, 'userAgent', prevUaDesc);
      if (prevCapacitor === undefined) {
        delete (globalThis as Record<string, unknown>).Capacitor;
      } else {
        (globalThis as Record<string, unknown>).Capacitor = prevCapacitor;
      }
      directFileTransferMocks.useUploadFileWithDirectFallbackMock = false;
      setServerR2RelayEnabled(false);
    }
  });

  it('closes the open upload menu when switching activeSession or serverId across upload-capable scopes (Android split default menu, mobile split default menu, and desktop default menu)', async () => {
    const { setServerR2RelayEnabled, setFileRelayUser, saveServerDefaultUploadTransport } = await import('../../src/r2-relay-preference.js');
    const prevInnerWidth = window.innerWidth;
    const prevCapacitor = (globalThis as Record<string, unknown>).Capacitor;
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
      ok: true,
      attachment: { id: 'att-switch', serverId: 'srv-b', daemonPath: '/tmp/switch.txt' },
    });

    try {
      // Android mobile split default context menu closes on session/server switches and reopens cleanly on the new scope.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
      };
      setServerR2RelayEnabled(true);
      setFileRelayUser('user-switch');
      saveServerDefaultUploadTransport('user-switch', 'srv-a', 'r2_relay');
      saveServerDefaultUploadTransport('user-switch', 'srv-b', 'r2_relay');
      const { rerender } = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-a"
          activeSession={makeSession({ name: 'session-a' })}
          quickData={makeQuickData() as any}
        />,
      );

      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.getByTestId('composer-upload-direct-btn')).toBeTruthy();
      fireEvent.contextMenu(screen.getByTestId('composer-r2-upload-btn'));
      expect(screen.getByTestId('composer-upload-menu')).toBeTruthy();

      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-a"
          activeSession={makeSession({ name: 'session-b' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      fireEvent.contextMenu(screen.getByTestId('composer-r2-upload-btn'));
      expect(screen.getByTestId('composer-upload-menu')).toBeTruthy();

      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-b"
          activeSession={makeSession({ name: 'session-b' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      expect(screen.getByTestId('composer-upload-menu').getAttribute('data-upload-transport')).toBe('r2_relay');
      fireEvent.click(screen.getByTestId('composer-upload-files-btn'));
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      const r2Input = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      const file = new File(['switch-content'], 'switch.txt', { type: 'text/plain' });
      Object.defineProperty(r2Input, 'files', { configurable: true, value: [file] });
      await act(async () => {
        fireEvent(r2Input, new Event('change', { bubbles: true }));
      });
      await waitFor(() => {
        expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledWith(expect.objectContaining({
          serverId: 'srv-b',
          file,
          preferRelay: true,
        }));
      });

      // Mobile non-Android split default context menu closes on scope switch and updates default dots.
      delete (globalThis as Record<string, unknown>).Capacitor;
      setFileRelayUser('user-switch');
      saveServerDefaultUploadTransport('user-switch', 'srv-a', 'r2_relay');
      saveServerDefaultUploadTransport('user-switch', 'srv-b', null);
      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-a"
          activeSession={makeSession({ name: 'session-a' })}
          quickData={makeQuickData() as any}
        />,
      );
      fireEvent.contextMenu(screen.getByTestId('composer-r2-upload-btn'));
      expect(screen.getByTestId('composer-upload-menu')).toBeTruthy();
      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-b"
          activeSession={makeSession({ name: 'session-a' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      // Desktop split default context menu also closes on scope switch and updates default dots synchronously.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      setFileRelayUser('user-switch');
      saveServerDefaultUploadTransport('user-switch', 'srv-a', 'r2_relay');
      saveServerDefaultUploadTransport('user-switch', 'srv-b', null);
      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-a"
          activeSession={makeSession({ name: 'session-a' })}
          quickData={makeQuickData() as any}
        />,
      );
      const relayBtnA = screen.getByTestId('composer-r2-upload-btn');
      expect(relayBtnA.getAttribute('data-default-transport')).toBe('r2_relay');
      fireEvent.contextMenu(relayBtnA);
      expect(screen.getByTestId('composer-upload-menu')).toBeTruthy();

      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-b"
          activeSession={makeSession({ name: 'session-a' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      expect(screen.getByTestId('composer-r2-upload-btn').getAttribute('data-default-transport')).toBeNull();
      expect(screen.getByTestId('composer-upload-direct-btn').getAttribute('data-default-transport')).toBeNull();
    } finally {
      if (prevCapacitor === undefined) delete (globalThis as Record<string, unknown>).Capacitor;
      else (globalThis as Record<string, unknown>).Capacitor = prevCapacitor;
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevInnerWidth });
      directFileTransferMocks.useUploadFileWithDirectFallbackMock = false;
      setServerR2RelayEnabled(false);
    }
  });

  it('keeps the upload menu inside desktop .session-pane and dragged .subsession-window clip bounds', async () => {
    const { setServerR2RelayEnabled, setFileRelayUser, saveServerDefaultUploadTransport } = await import('../../src/r2-relay-preference.js');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    let clipRect = { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 };
    let anchorRect = { left: 61, top: 750, right: 93, bottom: 782, width: 32, height: 32 };
    const menuSize = { width: 168, height: 48 };

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('session-pane') || this.classList.contains('subsession-window')) {
        return { ...clipRect, x: clipRect.left, y: clipRect.top, toJSON: () => clipRect } as DOMRect;
      }
      if (this.classList.contains('composer-upload-menu-anchor')) {
        return { ...anchorRect, x: anchorRect.left, y: anchorRect.top, toJSON: () => anchorRect } as DOMRect;
      }
      if (this.classList.contains('composer-upload-menu')) {
        const isRight = this.classList.contains('is-align-right');
        const isDown = this.classList.contains('is-open-down');
        const left = isRight ? anchorRect.right - menuSize.width : anchorRect.left;
        const top = isDown ? anchorRect.bottom + 6 : anchorRect.top - 6 - menuSize.height;
        const rect = {
          left,
          top,
          right: left + menuSize.width,
          bottom: top + menuSize.height,
          width: menuSize.width,
          height: menuSize.height,
        };
        return { ...rect, x: rect.left, y: rect.top, toJSON: () => rect } as DOMRect;
      }
      return originalGetBoundingClientRect.call(this);
    });

    try {
      setServerR2RelayEnabled(true);
      setFileRelayUser('user-clip');
      saveServerDefaultUploadTransport('user-clip', 'srv-clip', 'r2_relay');

      // 1) Desktop left-edge process composer (anchor x=61..93): right-click menu expands rightward, never x=-75!
      const paneHost = document.createElement('div');
      paneHost.className = 'session-pane';
      paneHost.style.overflow = 'hidden';
      document.body.appendChild(paneHost);

      const { unmount } = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-clip"
          activeSession={makeSession({ name: 'desktop-left', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
        { container: paneHost },
      );

      fireEvent.contextMenu(screen.getByTestId('composer-r2-upload-btn'));
      const leftMenu = screen.getByTestId('composer-upload-menu');
      expect(leftMenu.classList.contains('is-align-left')).toBe(true);
      expect(leftMenu.classList.contains('is-open-up')).toBe(true);
      const leftRect = leftMenu.getBoundingClientRect();
      expect(leftRect.left).toBeGreaterThanOrEqual(clipRect.left);
      expect(leftRect.right).toBeLessThanOrEqual(clipRect.right);
      expect(leftRect.top).toBeGreaterThanOrEqual(clipRect.top);
      unmount();
      paneHost.remove();

      // 2) Dragged floating SubSessionWindow near top-right boundary: right-click menu flips leftward and downward cleanly!
      clipRect = { left: 960, top: 8, right: 1272, bottom: 260, width: 312, height: 252 };
      anchorRect = { left: 1220, top: 38, right: 1252, bottom: 70, width: 32, height: 32 };
      const winHost = document.createElement('div');
      winHost.className = 'subsession-window';
      winHost.style.overflow = 'hidden';
      document.body.appendChild(winHost);

      render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-clip"
          activeSession={makeSession({ name: 'sub-dragged', runtimeType: 'transport' })}
          quickData={makeQuickData() as any}
        />,
        { container: winHost },
      );

      fireEvent.contextMenu(screen.getByTestId('composer-upload-direct-btn'));
      const draggedMenu = screen.getByTestId('composer-upload-menu');
      expect(draggedMenu.classList.contains('is-align-right')).toBe(true);
      expect(draggedMenu.classList.contains('is-open-down')).toBe(true);
      const draggedRect = draggedMenu.getBoundingClientRect();
      expect(draggedRect.left).toBeGreaterThanOrEqual(clipRect.left);
      expect(draggedRect.right).toBeLessThanOrEqual(clipRect.right);
      expect(draggedRect.top).toBeGreaterThanOrEqual(clipRect.top);
      expect(draggedRect.bottom).toBeLessThanOrEqual(clipRect.bottom);
      winHost.remove();
    } finally {
      saveServerDefaultUploadTransport('user-clip', 'srv-clip', null);
      rectSpy.mockRestore();
      setServerR2RelayEnabled(false);
    }
  });

  it('converts available viewport width by getActiveCssZoom() before writing CSS maxWidth and comparing against 168px minWidth', async () => {
    const { setServerR2RelayEnabled, setFileRelayUser, saveServerDefaultUploadTransport } = await import('../../src/r2-relay-preference.js');
    const prevInnerWidth = window.innerWidth;
    const prevInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 360 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 780 });

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    let anchorRect = { left: 296, top: 700, right: 344, bottom: 744, width: 48, height: 44 };
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('composer-upload-menu-anchor')) {
        return { ...anchorRect, x: anchorRect.left, y: anchorRect.top, toJSON: () => anchorRect } as DOMRect;
      }
      if (this.classList.contains('composer-upload-menu')) {
        const rect = { left: 20, top: 610, right: 344, bottom: 694, width: 324, height: 84 };
        return { ...rect, x: rect.left, y: rect.top, toJSON: () => rect } as DOMRect;
      }
      return originalGetBoundingClientRect.call(this);
    });

    try {
      setServerR2RelayEnabled(true);
      setFileRelayUser('user-zoom');
      saveServerDefaultUploadTransport('user-zoom', 'srv-zoom', 'r2_relay');
      applyUiScale(150);

      const { unmount } = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-zoom"
          activeSession={makeSession({ name: 'mobile-zoom', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.contextMenu(screen.getByTestId('composer-r2-upload-btn'));
      const menu = screen.getByTestId('composer-upload-menu');
      // Available viewport width = 344px leftward; at 150% zoom -> 344 / 1.5 = 229.33 CSS px -> floor - 4 = 225px CSS maxWidth.
      expect(menu.style.maxWidth).toBe('225px');
      expect(menu.style.minWidth).toBe('');

      // Narrow clip where zoomed viewport space >= 168px (200px) yet CSS space < 168px (200 / 1.5 = 133.3px -> 129px).
      anchorRect = { left: 180, top: 700, right: 200, bottom: 744, width: 20, height: 44 };
      await act(async () => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(menu.style.maxWidth).toBe('129px');
      expect(menu.style.minWidth).toBe('0px');
      unmount();
    } finally {
      applyUiScale(100);
      saveServerDefaultUploadTransport('user-zoom', 'srv-zoom', null);
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight });
      setServerR2RelayEnabled(false);
    }
  });

  it('keeps upload button(s) enabled with normal icon/label during an active upload and allows starting a second concurrent upload while keeping Send blocked', async () => {
    const resolvers: Array<(value: { attachment: { daemonPath: string } }) => void> = [];
    uploadFileMock.mockImplementation(() => new Promise((resolve) => {
      resolvers.push(resolve);
    }));

    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'concurrent-up' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'waiting for uploads';
    fireEvent.input(input);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const firstFile = new File(['one'], 'first.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [firstFile] });
    await act(async () => {
      fireEvent(fileInput, new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));

    // Upload button stays enabled, clickable, and keeps its normal clip icon/label while uploading.
    const uploadBtn = screen.getByTitle('upload_file') as HTMLButtonElement;
    expect(uploadBtn.disabled).toBe(false);
    expect(uploadBtn.textContent).not.toBe('...');
    expect(uploadBtn.textContent).not.toBe('…');

    // Send remains blocked until both uploads commit their daemon paths.
    const sendBtn = screen.getByRole('button', { name: /send/i }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);

    // Selecting a second file while the first upload is in flight starts a concurrent upload.
    const secondFile = new File(['two'], 'second.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [secondFile] });
    await act(async () => {
      fireEvent.click(uploadBtn);
      fireEvent(fileInput, new Event('change', { bubbles: true }));
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2));
    expect(sendBtn.disabled).toBe(true);

    await act(async () => {
      resolvers[0]?.({ attachment: { daemonPath: '/tmp/first.txt' } });
      await Promise.resolve();
    });
    expect(sendBtn.disabled).toBe(true);

    await act(async () => {
      resolvers[1]?.({ attachment: { daemonPath: '/tmp/second.txt' } });
      await Promise.resolve();
    });
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
  });

  it('recovers crash-safe dictation draft into composer when sessionStorage is empty after reload, and skips recovery for incognito sessions', async () => {
    const {
      writeVoiceDictationDraft,
      readVoiceDictationDraft,
      deleteVoiceDictationDraft,
    } = await import('../../src/voice-dictation-draft.js');
    localStorage.clear();
    sessionStorage.clear();
    const scope = 'srv-rec:session:sess-rec';
    writeVoiceDictationDraft({ scope, text: 'recovered after crash', source: 'inline' });

    const { unmount } = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'sess-rec' })}
        quickData={makeQuickData() as any}
        serverId="srv-rec"
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    await waitFor(() => {
      expect(input.textContent).toBe('recovered after crash');
    });
    unmount();

    // Incognito sessions must ignore and never leak normal dictation drafts.
    writeVoiceDictationDraft({ scope: 'srv-inc:session:sess-inc', text: 'do not leak', source: 'overlay' });
    const inc = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'sess-inc', incognito: true })}
        quickData={makeQuickData() as any}
        serverId="srv-inc"
      />,
    );
    expect(screen.getByRole('textbox').textContent).toBe('');
    expect(readVoiceDictationDraft('srv-inc:session:sess-inc')?.text).toBe('do not leak');
    inc.unmount();

    deleteVoiceDictationDraft(scope);
    deleteVoiceDictationDraft('srv-inc:session:sess-inc');
  });

  it('recovers appended dictation on normal reload when sessionStorage still holds the pre-dictation baseline, and keeps conflicting drafts intact', async () => {
    const {
      writeVoiceDictationDraft,
      readVoiceDictationDraft,
      readVoiceDictationRecoveryDraft,
      deleteVoiceDictationDraft,
      deleteVoiceDictationRecoveryDraft,
    } = await import('../../src/voice-dictation-draft.js');
    localStorage.clear();
    sessionStorage.clear();

    // Case 1: sessionStorage still has the pre-dictation baseline -> auto-recover full text.
    const baseScope = 'srv-base:session:sess-base';
    sessionStorage.setItem(`rcc_draft_${baseScope}`, 'existing draft');
    writeVoiceDictationDraft({
      scope: baseScope,
      text: 'existing draft appended speech',
      baseText: 'existing draft',
      source: 'overlay',
    });
    const view1 = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'sess-base' })}
        quickData={makeQuickData() as any}
        serverId="srv-base"
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole('textbox').textContent).toBe('existing draft appended speech');
    });
    expect(sessionStorage.getItem(`rcc_draft_${baseScope}`)).toBe('existing draft appended speech');
    view1.unmount();

    // Case 2: sessionStorage has a newer unrelated draft -> keep it and park backup in recovery slot.
    const conflictScope = 'srv-conf:session:sess-conf';
    sessionStorage.setItem(`rcc_draft_${conflictScope}`, 'newer manual draft');
    writeVoiceDictationDraft({
      scope: conflictScope,
      text: 'old draft appended speech',
      baseText: 'old draft',
      source: 'overlay',
    });
    const view2 = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'sess-conf' })}
        quickData={makeQuickData() as any}
        serverId="srv-conf"
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole('textbox').textContent).toBe('newer manual draft');
    });
    expect(readVoiceDictationDraft(conflictScope)).toBeNull();
    expect(readVoiceDictationRecoveryDraft(conflictScope)?.text).toBe('old draft appended speech');
    view2.unmount();

    deleteVoiceDictationDraft(baseScope);
    deleteVoiceDictationDraft(conflictScope);
    deleteVoiceDictationRecoveryDraft(conflictScope);
  });

  it('surfaces specific disconnected and terminal send errors in VoiceOverlay and clears stale sendWarning on ordinary reopen', async () => {
    const ws = {
      ...makeWs(),
      sendChecked: vi.fn(() => false),
    };
    const { rerender } = render(
      <SessionControls
        ws={ws as any}
        connected={true}
        serverId="srv-err"
        activeSession={makeSession({
          name: 'sess-err',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['queued text'],
          transportPendingMessageEntries: [{ clientMessageId: 'q-1', text: 'queued text' }],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    // Open VoiceOverlay first, trigger editing the queued message, then send while WS sendChecked returns false.
    fireEvent.click(screen.getByTitle('voice_input'));
    fireEvent.click(screen.getByRole('button', { name: /edit/i }));
    const overlayProps1 = (voiceOverlayMock.props as any);
    expect(overlayProps1.open).toBe(true);
    let outcome: string = '';
    await act(async () => {
      outcome = overlayProps1.onSend('edited queued');
      await Promise.resolve();
    });
    expect(outcome).toBe('rejected');
    expect(String(overlayProps1.getLastSendWarning?.())).toContain('send_failed_disconnected');
    await waitFor(() => {
      expect(String((voiceOverlayMock.props as any).sendWarning)).toContain('send_failed_disconnected');
    });

    // Closing with × clears parent sendWarning so immediately reopening does not show the stale alert.
    fireEvent.click(screen.getByText('voice-overlay-close'));
    await waitFor(() => {
      expect((voiceOverlayMock.props as any).open).toBe(false);
      expect((voiceOverlayMock.props as any).sendWarning).toBeNull();
    });
    const inputEl = screen.getByRole('textbox') as HTMLDivElement;
    inputEl.textContent = '';
    fireEvent.input(inputEl);
    inputEl.blur();
    fireEvent.blur(inputEl);
    await waitFor(() => {
      expect(screen.getByTitle('voice_input').getAttribute('data-voice-intent')).toBe('overlay');
    });
    fireEvent.click(screen.getByTitle('voice_input'));
    await waitFor(() => {
      expect((voiceOverlayMock.props as any).open).toBe(true);
      expect((voiceOverlayMock.props as any).sendWarning).toBeNull();
    });

    // Also verify non-queued terminal send error surfaces formatted error text in VoiceOverlay.
    const throwTerminal = () => {
      throw new Error('Message too large');
    };
    const throwingWs = {
      ...makeWs(),
      sendSessionCommand: vi.fn(throwTerminal),
      sendSessionCommandUrgent: vi.fn(throwTerminal),
      sendInput: vi.fn(throwTerminal),
    };
    rerender(
      <SessionControls
        ws={throwingWs as any}
        connected={true}
        serverId="srv-err"
        activeSession={makeSession({ name: 'sess-err-2', runtimeType: 'process', state: 'idle' })}
        quickData={makeQuickData() as any}
      />,
    );
    const overlayProps2 = (voiceOverlayMock.props as any);
    let termOutcome: string = '';
    await act(async () => {
      termOutcome = overlayProps2.onSend('terminal fail');
      await Promise.resolve();
    });
    expect(termOutcome).toBe('rejected');
    expect(String(overlayProps2.getLastSendWarning?.())).toContain('Message too large');
    await waitFor(() => {
      expect(String((voiceOverlayMock.props as any).sendWarning)).toContain('Message too large');
    });
  });

});
