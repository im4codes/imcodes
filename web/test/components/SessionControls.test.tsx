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
import { resetReconnectOutboxForTests } from '../../src/util/reconnect-send-outbox.js';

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

describe('SessionControls', () => {
  afterEach(() => { resetReconnectOutboxForTests(); setupSessionControlsAfterEach(__resetPrefCacheForTests); });
  beforeEach(() => { resetReconnectOutboxForTests(); setupSessionControlsBeforeEach(); });

  it('renders input and send button', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    expect(screen.getByRole('textbox')).toBeDefined();
    expect(screen.getByRole('button', { name: /send/i })).toBeDefined();
  });

  it('prewarms the selected daemon for chat attachments and releases on disconnect or server change', () => {
    const ws = makeWs();
    ws.targetsServer.mockImplementation((candidate: string) => candidate === 'srv-1');
    const releaseOnDisconnect = vi.fn();
    directFileTransferMocks.prewarmDirectFileLease.mockReturnValueOnce(releaseOnDisconnect);
    const view = render(
      <SessionControls
        ws={ws as any}
        connected
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_attachment_brain' })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(directFileTransferMocks.prewarmDirectFileLease).toHaveBeenCalledWith(ws, 'srv-1');

    view.rerender(
      <SessionControls
        ws={ws as any}
        connected={false}
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_attachment_brain' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(releaseOnDisconnect).toHaveBeenCalledOnce();

    const releaseOnServerChange = vi.fn();
    directFileTransferMocks.prewarmDirectFileLease.mockReturnValueOnce(releaseOnServerChange);
    view.rerender(
      <SessionControls
        ws={ws as any}
        connected
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_attachment_brain' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(directFileTransferMocks.prewarmDirectFileLease).toHaveBeenCalledTimes(2);

    view.rerender(
      <SessionControls
        ws={ws as any}
        connected
        serverId="srv-2"
        activeSession={makeSession({ name: 'deck_attachment_brain' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(releaseOnServerChange).toHaveBeenCalledOnce();
    expect(directFileTransferMocks.prewarmDirectFileLease).toHaveBeenCalledTimes(2);
  });

  it('does not request chat attachment prewarm while disconnected', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        connected={false}
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_attachment_brain' })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(directFileTransferMocks.prewarmDirectFileLease).not.toHaveBeenCalled();
  });

  it('shares top-edge desktop resizing across every window and persists it', async () => {
    render(
      <>
        <SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'main-window' })} quickData={makeQuickData() as any} />
        <SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'sub-window' })} quickData={makeQuickData() as any} />
      </>,
    );
    const inputs = screen.getAllByRole('textbox') as HTMLDivElement[];
    inputs[0].getBoundingClientRect = () => ({
      width: 600,
      height: 80,
      top: 0,
      right: 600,
      bottom: 80,
      left: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const topEdge = document.querySelector('.controls-composer-resize-edge') as HTMLDivElement;
    // Older jsdom releases do not expose `onpointerdown`, so Preact's event
    // compatibility path registers the listener with the original casing.
    const pointerDownEventName = 'onpointerdown' in topEdge ? 'pointerdown' : 'PointerDown';
    fireEvent(topEdge, new MouseEvent(pointerDownEventName, {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientY: 200,
    }));
    expect(document.body.classList.contains('composer-height-resizing')).toBe(true);
    expect(document.body.classList.contains('composer-height-resizing-top')).toBe(true);

    // Dragging the top edge UP grows the composer: the box keeps its footing on
    // the bottom and rises, so an upward pointer must add height, not subtract.
    fireEvent(window, new MouseEvent('pointermove', { clientY: 120 }));
    await waitFor(() => {
      for (const input of inputs) {
        expect(input.style.height).toBe('160px');
      }
    });
    fireEvent(window, new MouseEvent('pointerup', { clientY: 120 }));
    expect(localStorage.getItem(COMPOSER_HEIGHT_STORAGE_KEY)).toBe('160');
    expect(document.body.classList.contains('composer-height-resizing')).toBe(false);

    // And dragging back down shrinks it.
    fireEvent(topEdge, new MouseEvent(pointerDownEventName, {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientY: 200,
    }));
    fireEvent(window, new MouseEvent('pointermove', { clientY: 240 }));
    await waitFor(() => {
      for (const input of inputs) {
        expect(input.style.height).toBe('120px');
      }
    });
    fireEvent(window, new MouseEvent('pointerup', { clientY: 240 }));
    expect(localStorage.getItem(COMPOSER_HEIGHT_STORAGE_KEY)).toBe('120');

    cleanup();
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    expect((screen.getByRole('textbox') as HTMLDivElement).style.height).toBe('120px');
  });

  // The corner grip was removed when the controls moved under the input. If it
  // ever comes back it will land either stranded mid-box or on top of Send.
  it('renders no corner resize grip', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    expect(document.querySelector('.controls-composer-resize-corner')).toBeNull();
    expect(document.querySelector('.controls-composer-resize-handle')).toBeNull();
    expect(document.querySelector('.controls-composer-resize-edge')).not.toBeNull();
  });

  it('keeps the shared desktop height and resize affordance out of the mobile composer', () => {
    localStorage.setItem(COMPOSER_HEIGHT_STORAGE_KEY, '180');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);

    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(screen.queryByRole('separator', { name: 'Resize message input' })).toBeNull();
    expect(screen.queryByRole('separator', { name: 'Resize message input from top edge' })).toBeNull();
    expect(input.style.height).toBe('');
  });

  it('keeps compact transport cards to one-row input semantics and reuses the left queue-aware Stop toolbar', () => {
    localStorage.setItem(COMPOSER_HEIGHT_STORAGE_KEY, '180');

    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ runtimeType: 'transport', state: 'running' })}
        quickData={makeQuickData() as any}
        compact
      />,
    );

    const stop = screen.getByRole('button', { name: 'Stop' });
    const shortcuts = document.querySelector('.shortcuts-transport');
    expect(shortcuts?.firstElementChild).toBe(stop);
    expect(screen.queryByRole('separator', { name: 'Resize message input from top edge' })).toBeNull();
    expect((screen.getByRole('textbox') as HTMLDivElement).style.height).toBe('');
  });

  it('shows copy group action only for main-session controls and hides it from sub/compact surfaces', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        serverId="server-1"
        sessions={[mainSession]}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    expect(screen.getByText('Copy session group')).toBeDefined();
    fireEvent.click(screen.getByText('Copy session group'));
    expect(screen.getByRole('dialog')).toBeDefined();
    expect(screen.getByDisplayValue('deck_my-project_brain')).toBeDefined();
    expect(screen.getByText('deck_my_project_1_brain')).toBeDefined();
    expect(screen.queryByText('brain copy')).toBeNull();

    cleanup();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        subSessionId="abc"
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    expect(screen.queryByText('Copy session group')).toBeNull();

    cleanup();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={subSession('deck_sub_worker', 'Worker')}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    expect(screen.queryByText('Copy session group')).toBeNull();

    cleanup();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        compact
      />,
    );

    expect(screen.queryByTitle('actions')).toBeNull();
    expect(screen.queryByText('Copy session group')).toBeNull();
  });

  it('pins and unpins the active session from the session actions menu', () => {
    const onToggleSessionPin = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        onToggleSessionPin={onToggleSessionPin}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    fireEvent.click(screen.getByText('Pin'));
    expect(onToggleSessionPin).toHaveBeenCalledWith('deck_my-project_brain');
    expect(screen.queryByText('Pin')).toBeNull();

    cleanup();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessionPinned
        onToggleSessionPin={onToggleSessionPin}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    fireEvent.click(screen.getByText('Unpin'));
    expect(onToggleSessionPin).toHaveBeenLastCalledWith('deck_my-project_brain');
  });

  it('shows typed colored icons for every session action menu option', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        serverId="server-1"
        sessions={[mainSession]}
        quickData={makeQuickData() as any}
        onSettings={vi.fn()}
        onToggleSessionPin={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    const menu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(menu).toBeTruthy();

    const expected: Array<[string, string]> = [
      ['Pin', 'session-action-menu-icon-pin'],
      ['Restart', 'session-action-menu-icon-restart'],
      ['Start fresh', 'session-action-menu-icon-new'],
      ['Rename', 'session-action-menu-icon-rename'],
      ['settings', 'session-action-menu-icon-settings'],
      ['Copy session group', 'session-action-menu-icon-clone'],
      ['Stop', 'session-action-menu-icon-stop'],
    ];

    for (const [label, iconClass] of expected) {
      const button = within(menu).getByRole('button', { name: label });
      expect(button.querySelector(`.${iconClass}`)).toBeTruthy();
    }
  });

  it('uses the same unpin-first stop guard in the session action menu', () => {
    const onStopProject = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        onStopProject={onStopProject}
        stopBlockedByPinned
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    const stopButton = screen.getByRole('button', { name: /unpin tab first to stop/i });
    expect((stopButton as HTMLButtonElement).disabled).toBe(true);
    expect(stopButton.querySelector('.session-action-menu-icon-unpin')).toBeTruthy();
    expect(onStopProject).not.toHaveBeenCalled();
  });

  it('shows the pin action for sub-sessions when onToggleSessionPin is provided, and hides it when omitted or compact', () => {
    const onToggleSessionPin = vi.fn();
    const { rerender } = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        subSessionId="abc"
        quickData={makeQuickData() as any}
        sessionPinned={false}
        onToggleSessionPin={onToggleSessionPin}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    const pinButton = screen.getByRole('button', { name: 'Pin' });
    expect(pinButton.querySelector('.session-action-menu-icon-pin')).toBeTruthy();
    fireEvent.click(pinButton);
    expect(onToggleSessionPin).toHaveBeenCalledTimes(1);
    expect(onToggleSessionPin).toHaveBeenLastCalledWith('deck_my-project_brain');

    rerender(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        subSessionId="abc"
        quickData={makeQuickData() as any}
        sessionPinned={true}
        onToggleSessionPin={onToggleSessionPin}
      />,
    );
    fireEvent.click(screen.getByTitle('actions'));
    const unpinButton = screen.getByRole('button', { name: 'Unpin' });
    expect(unpinButton.querySelector('.session-action-menu-icon-unpin')).toBeTruthy();
    fireEvent.click(unpinButton);
    expect(onToggleSessionPin).toHaveBeenCalledTimes(2);
    expect(onToggleSessionPin).toHaveBeenLastCalledWith('deck_my-project_brain');

    cleanup();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        subSessionId="abc"
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByTitle('actions'));
    expect(screen.queryByRole('button', { name: 'Pin' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull();

    cleanup();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        subSessionId="abc"
        quickData={makeQuickData() as any}
        compact
        onToggleSessionPin={onToggleSessionPin}
      />,
    );

    expect(screen.queryByTitle('actions')).toBeNull();
    expect(screen.queryByText('Pin')).toBeNull();
  });

  it('blocks sub-session stop when stopBlockedByPinned is explicitly true', () => {
    const onSubStop = vi.fn();
    const onErrorToast = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        subSessionId="abc"
        quickData={makeQuickData() as any}
        onSubStop={onSubStop}
        onErrorToast={onErrorToast}
        stopBlockedByPinned
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    const stopButton = screen.getByRole('button', { name: /unpin tab first to stop/i }) as HTMLButtonElement;
    expect(stopButton.disabled).toBe(true);
    // Bypass disabled attribute to verify the handleMenuAction guard itself blocks stop.
    stopButton.disabled = false;
    fireEvent.click(stopButton);
    expect(onSubStop).not.toHaveBeenCalled();
    expect(onErrorToast).toHaveBeenCalledWith(expect.stringMatching(/unpin/i));
  });

  it('keeps openspec through p2p settings controls visible in compact card mode', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ projectDir: '/tmp/project' })}
        quickData={makeQuickData() as any}
        compact
      />,
    );
    expect(screen.getByText('OpenSpec')).toBeDefined();
    expect(screen.getByText('Team')).toBeDefined();
    expect(screen.getByLabelText('settings_button')).toBeDefined();
    expect(document.querySelector('.shortcuts')).toBeNull();
  });

  it('hides OpenSpec for mobile Shell and gives the whole toolbar row to shortcuts', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({
          name: 'deck_proj_shell',
          agentType: 'shell',
          projectDir: '/tmp/project',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByText('OpenSpec')).toBeNull();
    const row = container.querySelector('.shortcuts-row');
    const shortcuts = row?.querySelector('.shortcuts');
    expect(shortcuts).toBeTruthy();
    expect(shortcuts?.querySelector('.shell-quick-trigger')).toBeTruthy();
    expect(row?.querySelector('.shortcuts-meta-scroll')).toBeNull();
    expect(row?.children).toHaveLength(1);
    expect(row?.firstElementChild).toBe(shortcuts);
  });

  it('reports card overlay state when compact dropdowns open', () => {
    const onOverlayOpenChange = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ projectDir: '/tmp/project' })}
        quickData={makeQuickData() as any}
        compact
        onOverlayOpenChange={onOverlayOpenChange}
      />,
    );

    fireEvent.click(screen.getByText('OpenSpec'));
    expect(onOverlayOpenChange).toHaveBeenLastCalledWith(true);
    expect(document.querySelector('.menu-dropdown-openspec')).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(onOverlayOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('shows shortcut triggers and the upload hint on the second desktop placeholder line', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: DEFAULT_INNER_WIDTH });
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('Send to my-project…\n/ commands · # phrases · @ files/agents · ; aliases · ^ nodes · % tasks · paste or drag files');
  });

  it('keeps the placeholder short on mobile', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const view = render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('Hold to talk · tap to type');
    voiceOverlayMock.inputAvailable = false;
    try {
      view.rerender(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
      expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('Send to my-project…');
    } finally {
      voiceOverlayMock.inputAvailable = true;
    }
  });

  it('shows the current desktop target on focus and tracks session switches', () => {
    const firstSession = makeSession({ name: 'deck_project_brain', project: 'project-a', label: 'Main workspace' });
    const secondSession = makeSession({ name: 'deck_sub_monitor', project: 'project-a', label: 'Monitor' });
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={firstSession}
        sessionDisplayName="Main workspace"
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;

    expect(screen.queryByRole('status', { name: 'Message target: Main workspace' })).toBeNull();
    act(() => input.focus());

    const firstTarget = screen.getByRole('status', { name: 'Message target: Main workspace' });
    expect(firstTarget.querySelector('.controls-target-label')?.textContent).toBe('Sending to');
    expect(firstTarget.querySelector('.controls-target-name')?.textContent).toBe('Main workspace');
    expect(firstTarget.querySelector('.controls-target-name')?.getAttribute('title')).toBe('Main workspace');

    input.textContent = 'check production';
    fireEvent.input(input);

    view.rerender(
      <SessionControls
        ws={makeWs() as any}
        activeSession={secondSession}
        subSessionId="monitor"
        sessionDisplayName="Production monitor with a deliberately long tab name"
        quickData={makeQuickData() as any}
        sessions={[firstSession]}
        subSessions={[{
          sessionName: secondSession.name,
          type: secondSession.agentType,
          label: secondSession.label,
          state: secondSession.state,
          parentSession: firstSession.name,
        }]}
      />,
    );
    const switchedTarget = screen.getByRole('status', {
      name: 'Message target: Main workspace → Production monitor with a deliberately long tab name',
    });
    expect(switchedTarget.querySelector('.controls-target-parent')?.textContent).toBe('Main workspace');
    expect(switchedTarget.querySelector('.controls-target-arrow')?.textContent).toBe('→');
    expect(switchedTarget.querySelector('.controls-target-child')?.textContent)
      .toBe('Production monitor with a deliberately long tab name');
    expect(switchedTarget.querySelector('.controls-target-name')?.getAttribute('title'))
      .toBe('Main workspace → Production monitor with a deliberately long tab name');

    const switchedInput = screen.getByRole('textbox') as HTMLDivElement;
    switchedInput.textContent = '@';
    fireEvent.input(switchedInput);
    expect(document.querySelector('.controls-target-bubble')).toBeNull();
    expect(screen.getByRole('button', { name: 'files' })).toBeDefined();

    switchedInput.textContent = '';
    fireEvent.input(switchedInput);
    expect(screen.getByRole('status', {
      name: 'Message target: Main workspace → Production monitor with a deliberately long tab name',
    })).toBeDefined();
    act(() => switchedInput.blur());
    expect(document.querySelector('.controls-target-bubble')).toBeNull();
  });

  it('keeps the target bubble while focused after sending and never shows it on mobile', () => {
    const ws = makeWs();
    const desktop = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_monitor', label: 'Monitor' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    act(() => input.focus());
    expect(document.querySelector('.controls-target-bubble')).toBeTruthy();
    input.textContent = 'status';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(document.querySelector('.controls-target-bubble')).toBeTruthy();
    act(() => input.blur());
    expect(document.querySelector('.controls-target-bubble')).toBeNull();
    desktop.unmount();

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'deck_sub_monitor', label: 'Monitor' })}
        quickData={makeQuickData() as any}
      />,
    );
    const mobileInput = screen.getByRole('textbox') as HTMLDivElement;
    act(() => mobileInput.focus());
    mobileInput.textContent = 'status';
    fireEvent.input(mobileInput);
    expect(document.querySelector('.controls-target-bubble')).toBeNull();
  });

  it('keeps the desktop target bubble in the Stop toolbar instead of over the upload list', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeTransportSession({ name: 'deck_project_brain', label: 'Main workspace' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    act(() => input.focus());

    const target = screen.getByRole('status', { name: 'Message target: Main workspace' });
    const stop = screen.getByRole('button', { name: 'Stop' });
    expect(target.parentElement).toBe(stop.parentElement);
    expect(target.parentElement?.classList.contains('shortcuts')).toBe(true);
    expect(target.closest('.controls-composer')).toBeNull();
  });


  it('uses the parent connected prop instead of a stale ws.connected getter', () => {
    const ws = makeWs() as any;
    ws.connected = false;
    render(
      <SessionControls
        ws={ws}
        connected={true}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('Send to my-project…\n/ commands · # phrases · @ files/agents · ; aliases · ^ nodes · % tasks · paste or drag files');
  });

  it('shows embedded voice and paste flush right without compact send when empty on mobile, and reveals enabled compact send on input', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    expect(document.querySelector('.btn-send-embedded-compact')).toBeNull();
    expect(document.querySelector('.btn-voice-embedded')).toBeTruthy();
    expect(document.querySelector('.btn-paste-embedded')).toBeTruthy();
    expect(document.querySelector('.controls-composer-trailing-reserve-send')).toBeNull();
    expect(screen.getByTitle('voice_input')).toBeDefined();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'hi';
    fireEvent.input(input);
    const sendBtn = document.querySelector('.btn-send-embedded-compact') as HTMLButtonElement | null;
    expect(sendBtn).toBeTruthy();
    expect(sendBtn!.disabled).toBe(false);
  });

  it('uses an icon-only mobile delivery toggle and places attachment after voice inside the composer', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-compose"
        activeSession={makeTransportSession({ name: 'transport-mobile' })}
        quickData={makeQuickData() as any}
      />,
    );
    const toggle = screen.getByRole('button', {
      name: 'Append: Add to the current reply at the next safe boundary',
    });
    expect(toggle.classList.contains('composer-delivery-mode-mobile')).toBe(true);
    expect(toggle.textContent).toBe('');

    const trailing = container.querySelector('.controls-composer-trailing-actions');
    expect(trailing).toBeTruthy();
    expect(trailing!.classList.contains('controls-composer-trailing-reserve-send')).toBe(false);
    expect(Array.from(trailing!.children).map((node) => (node as HTMLElement).className)).toEqual([
      expect.stringContaining('btn-voice-embedded'),
      expect.stringContaining('btn-paste-embedded'),
      expect.stringContaining('btn-attachment-embedded'),
    ]);
    expect(trailing!.querySelector('.btn-send-embedded-compact')).toBeNull();
    expect(screen.getAllByTitle('upload_file')).toHaveLength(1);
  });

  it('shows the current delivery mode in a toast after each mobile toggle', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeTransportSession({ name: 'transport-mobile-toast' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', {
      name: 'Append: Add to the current reply at the next safe boundary',
    }));
    const queueToast = screen.getByText('Current mode: Queue').closest('[role="status"]');
    expect(queueToast?.classList.contains('is-queue')).toBe(true);

    fireEvent.click(screen.getByRole('button', {
      name: 'Queue: Wait until the current reply finishes',
    }));
    const appendToast = screen.getByText('Current mode: Append').closest('[role="status"]');
    expect(appendToast?.classList.contains('is-append')).toBe(true);
    expect(screen.queryByText('Current mode: Queue')).toBeNull();
  });

  it('transforms the embedded voice button into a compact inline dictation toggle after typing on mobile and inserts at any cursor position across stop/restart', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    // Empty mobile composer keeps normal embedded mic (opens VoiceOverlay)
    const initialMic = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    expect(initialMic).toBeTruthy();
    expect(initialMic.classList.contains('btn-voice-embedded-compact')).toBe(false);

    // After typing, transforms into compact inline mic inside composer
    input.focus();
    input.textContent = 'hello world';
    const textNode = input.firstChild as Text;
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.setStart(textNode, 5);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    fireEvent.input(input);

    const compactMic = document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
    expect(compactMic).toBeTruthy();
    expect(compactMic.getAttribute('data-voice-mode')).toBe('inline-compact');
    expect(compactMic.getAttribute('aria-pressed')).toBe('false');

    // Touch pointerDown + synthetic trailing click deduplicates cleanly and starts inline dictation (no VoiceOverlay)
    fireEvent.pointerDown(compactMic, { button: 0, pointerType: 'touch' });
    fireEvent.click(compactMic);
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    expect(compactMic.classList.contains('btn-voice-inline-active')).toBe(true);
    expect(compactMic.getAttribute('aria-pressed')).toBe('true');

    voiceOverlayMock.onResult?.('there', false);
    expect(input.textContent).toBe('hello there world');

    // Stop via compact mic: preserves text and places caret after inserted dictation
    fireEvent.pointerDown(compactMic, { button: 0, pointerType: 'touch' });
    fireEvent.click(compactMic);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    expect(compactMic.classList.contains('btn-voice-inline-active')).toBe(false);
    expect(input.textContent).toBe('hello there world');
    expect(window.getSelection()?.getRangeAt(0).startOffset).toBe(11);

    // Move caret to start (offset 0) and restart inline dictation
    const updatedNode = input.firstChild as Text;
    const startRange = document.createRange();
    startRange.setStart(updatedNode, 0);
    startRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(startRange);
    fireEvent(document, new Event('selectionchange'));

    fireEvent.click(compactMic);
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
    voiceOverlayMock.onResult?.('Hi,', true);
    expect(input.textContent).toBe('Hi,hello there world');

    // Stop again keeping full text and updated caret
    fireEvent.click(compactMic);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledTimes(2);
    expect(input.textContent).toBe('Hi,hello there world');
    expect(window.getSelection()?.getRangeAt(0).startOffset).toBe(3);

    // Even if the composer blurs before tapping compact mic, the saved middle caret is still honored
    const afterStartNode = input.firstChild as Text;
    const savedMidRange = document.createRange();
    savedMidRange.setStart(afterStartNode, 8);
    savedMidRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(savedMidRange);
    fireEvent(document, new Event('selectionchange'));
    sel.removeAllRanges();
    input.blur();
    fireEvent.blur(input);

    fireEvent.click(compactMic);
    voiceOverlayMock.onResult?.('X', true);
    expect(input.textContent).toBe('Hi,hello X there world');
    fireEvent.click(compactMic);
  });

  it('keeps desktop external mic stationary in utility bar across focus, typing, and active inline dictation while switching SVG visual states cleanly', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const { container } = render(
      <SessionControls ws={makeWs() as any} serverId="srv-desktop" activeSession={makeSession()} quickData={makeQuickData() as any} />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;

    // Empty unfocused desktop normal web shows stationary desktop mic in overlay state
    const desktopMic = container.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    expect(desktopMic).toBeTruthy();
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(desktopMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
    expect(desktopMic.classList.contains('btn-voice-inline-ready')).toBe(false);
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();

    // Typing keeps desktop mic stationary in utility bar (NEVER moves into .controls-composer) and switches to inline-ready icon
    input.focus();
    input.textContent = 'hello';
    const sel = window.getSelection()!;
    const r = document.createRange();
    r.setStart(input.firstChild as Text, 5);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    fireEvent.input(input);

    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(desktopMic);
    expect(container.querySelector('.controls-composer .btn-voice-embedded')).toBeNull();
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('inline');
    expect(desktopMic.querySelector('[data-voice-icon="inline"]')).toBeTruthy();
    expect(desktopMic.classList.contains('btn-voice-inline-ready')).toBe(true);
    expect(input.classList.contains('controls-input-with-trailing-1')).toBe(false);

    // Clicking stationary desktop mic starts inline dictation at cursor without opening VoiceOverlay
    fireEvent.click(desktopMic);
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    expect(desktopMic.getAttribute('aria-pressed')).toBe('true');
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(true);
    expect(desktopMic.querySelector('[data-voice-icon="active"]')).toBeTruthy();

    // Even if partial is empty so text hasn't updated yet, stationary mic stays active
    voiceOverlayMock.onResult?.('', true);
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(desktopMic);

    // Append spoken phrase, stop, then clear text manually while still focused -> inline-ready icon stays until blurred
    voiceOverlayMock.onResult?.('world', false);
    expect(input.textContent).toBe('hello world');
    fireEvent.click(desktopMic);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    expect(desktopMic.getAttribute('aria-pressed')).toBe('false');
    expect(desktopMic.classList.contains('btn-voice-inline-ready')).toBe(true);
    expect(desktopMic.querySelector('[data-voice-icon="inline"]')).toBeTruthy();

    input.textContent = '';
    fireEvent.input(input);
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('inline');

    act(() => input.blur());
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(desktopMic);
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(desktopMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
  });

  it('switches mobile empty composer mic to compact inline mode immediately upon focus without typing, dictates inline, and reverts on blur', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    // Unfocused empty mobile composer keeps normal embedded mic which opens VoiceOverlay
    const unfocusedMic = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    expect(unfocusedMic).toBeTruthy();
    expect(unfocusedMic.classList.contains('btn-voice-embedded-compact')).toBe(false);
    expect(unfocusedMic.getAttribute('data-voice-mode')).toBeNull();
    expect(unfocusedMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(unfocusedMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
    fireEvent.click(unfocusedMic);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    fireEvent.click(screen.getByText('voice-overlay-close'));

    // Focusing empty composer (no typing) switches immediately to compact inline mic
    fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
    const compactMic = document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
    expect(compactMic).toBeTruthy();
    expect(compactMic.getAttribute('data-voice-mode')).toBe('inline-compact');
    expect(compactMic.getAttribute('data-voice-intent')).toBe('inline');
    expect(compactMic.classList.contains('btn-voice-inline-ready')).toBe(true);
    expect(compactMic.querySelector('[data-voice-icon="inline"]')).toBeTruthy();
    expect(compactMic.getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelector('.controls-composer')?.classList.contains('controls-composer-with-send-compact')).toBe(false);

    // Tapping compact mic starts inline dictation in empty composer (never opens VoiceOverlay)
    fireEvent.pointerDown(compactMic, { button: 0, pointerType: 'touch' });
    fireEvent.click(compactMic);
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    expect(compactMic.getAttribute('aria-pressed')).toBe('true');
    expect(compactMic.classList.contains('btn-voice-inline-active')).toBe(true);
    expect(compactMic.querySelector('[data-voice-icon="active"]')).toBeTruthy();

    // Blurring while inline dictation is active keeps compact mic stoppable
    act(() => input.blur());
    expect(document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact')).toBeTruthy();

    // Stop dictation (still empty & unfocused) -> reverts immediately to normal non-compact embedded mic
    fireEvent.pointerDown(compactMic, { button: 0, pointerType: 'touch' });
    fireEvent.click(compactMic);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    const revertedMic = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    expect(revertedMic).toBeTruthy();
    expect(revertedMic.classList.contains('btn-voice-embedded-compact')).toBe(false);
    expect(revertedMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(revertedMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();

    // Tapping reverted unfocused empty mic opens VoiceOverlay again
    fireEvent.click(revertedMic);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
  });

  it('keeps desktop web mic stationary on focus and switches icon intent immediately without typing', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const { container } = render(
      <SessionControls ws={makeWs() as any} serverId="srv-desktop-focus" activeSession={makeSession()} quickData={makeQuickData() as any} />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;

    // Unfocused empty desktop web keeps external mic and opens VoiceOverlay
    const externalMic = container.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    expect(externalMic).toBeTruthy();
    expect(externalMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(externalMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();
    fireEvent.click(externalMic);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    fireEvent.click(screen.getByText('voice-overlay-close'));

    // Focusing empty composer (no typing) keeps stationary desktop mic and switches visual intent to inline
    act(() => input.focus());
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(externalMic);
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();
    expect(container.querySelector('[data-composer-send="mobile-compact"]')).toBeNull();
    expect(input.classList.contains('controls-input-with-trailing-1')).toBe(false);
    expect(externalMic.getAttribute('data-voice-intent')).toBe('inline');
    expect(externalMic.classList.contains('btn-voice-inline-ready')).toBe(true);
    expect(externalMic.querySelector('[data-voice-icon="inline"]')).toBeTruthy();

    // Clicking stationary desktop mic starts inline dictation into empty composer without opening VoiceOverlay
    fireEvent.click(externalMic);
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    expect(externalMic.getAttribute('aria-pressed')).toBe('true');
    expect(externalMic.classList.contains('btn-voice-inline-active')).toBe(true);
    expect(externalMic.querySelector('[data-voice-icon="active"]')).toBeTruthy();

    voiceOverlayMock.onResult?.('dictated phrase', false);
    expect(input.textContent).toBe('dictated phrase');

    // Stop, clear, stay focused -> still inline-ready; blur while empty -> restores overlay visual state
    fireEvent.click(externalMic);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    input.textContent = '';
    fireEvent.input(input);
    expect(externalMic.classList.contains('btn-voice-inline-ready')).toBe(true);

    act(() => input.blur());
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(externalMic);
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();
    expect(externalMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(externalMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
    expect(input.classList.contains('controls-input-with-trailing-1')).toBe(false);
  });

  it('keeps stationary desktop mic mounted cleanly across Tab blur and outside blur without moving inside composer', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const { container } = render(
      <SessionControls ws={makeWs() as any} serverId="srv-desktop-tab" activeSession={makeSession()} quickData={makeQuickData() as any} />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;

    act(() => input.focus());
    const desktopMic = container.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    expect(desktopMic).toBeTruthy();
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('inline');

    act(() => desktopMic.focus());
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(desktopMic);
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('overlay');

    fireEvent.click(desktopMic);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    fireEvent.click(screen.getByText('voice-overlay-close'));

    act(() => input.focus());
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('inline');
    act(() => input.blur());
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(desktopMic);
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(document.activeElement).not.toBe(desktopMic);
  });

  it('keeps the compact inline mic inside mobile composer alongside stacked multiline attachment', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-compact-multi"
        activeSession={makeTransportSession({ name: 'transport-mobile-compact-multi' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
    input.textContent = 'line one\nline two';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
    expect(input.classList.contains('controls-input-with-trailing-3')).toBe(true);
    const trailing = container.querySelector('.controls-composer-trailing-actions');
    expect(trailing).toBeTruthy();
    expect(Array.from(trailing!.children).map((node) => (node as HTMLElement).className)).toEqual([
      expect.stringContaining('btn-voice-embedded-compact'),
      expect.stringContaining('btn-paste-embedded'),
      expect.stringContaining('btn-send-embedded-compact'),
    ]);
    expect(container.querySelector('.composer-mobile-side-actions .btn-attachment-mobile-stacked')).toBeTruthy();
  });

  it('shows compact circular mobile Send button beside compact inline mic, stops active dictation on tap, sends after blur, and hides on desktop', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        serverId="srv-mob-send"
        activeSession={makeTransportSession({ name: 'transport-mob-send' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;

    // 1. Idle unfocused empty mobile composer: Send button is hidden ([mic, paste, +]), flush right
    const trailingIdle = view.container.querySelector('.controls-composer-trailing-actions')!;
    expect(trailingIdle.classList.contains('controls-composer-trailing-reserve-send')).toBe(false);
    expect(view.container.querySelector('.controls-composer-with-reserve-send')).toBeNull();
    expect(view.container.querySelector('.controls-composer-with-send-compact')).toBeNull();
    expect(Array.from(trailingIdle.children).map((node) => (node as HTMLElement).className)).toEqual([
      expect.stringContaining('btn-voice-embedded'),
      expect.stringContaining('btn-paste-embedded'),
      expect.stringContaining('btn-attachment-embedded'),
    ]);
    expect(input.classList.contains('controls-input-with-trailing-3')).toBe(true);
    expect(view.container.querySelector('.btn-send-embedded-compact')).toBeNull();

    // 2. Focusing empty mobile composer keeps Send hidden ([compact mic, paste, +])
    fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
    const trailingFocused = view.container.querySelector('.controls-composer-trailing-actions')!;
    expect(Array.from(trailingFocused.children).map((node) => (node as HTMLElement).className)).toEqual([
      expect.stringContaining('btn-voice-embedded-compact'),
      expect.stringContaining('btn-paste-embedded'),
      expect.stringContaining('btn-attachment-embedded'),
    ]);
    expect(input.classList.contains('controls-input-with-trailing-3')).toBe(true);
    expect(view.container.querySelector('.btn-send-embedded-compact')).toBeNull();

    // 3. Dictating into empty composer reveals & enables Send; pointerdown prevents blur, and tapping Send stops active dictation, sends & hides Send again
    const compactMic = view.container.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
    fireEvent.pointerDown(compactMic, { button: 0, pointerType: 'touch' });
    fireEvent.click(compactMic);
    act(() => {
      voiceOverlayMock.onResult?.('dictated command', false);
    });
    expect(input.textContent).toBe('dictated command');
    const sendBtn = view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement;
    expect(sendBtn).toBeTruthy();
    expect(sendBtn.getAttribute('data-composer-send')).toBe('mobile-compact');
    expect(sendBtn.disabled).toBe(false);
    expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);
    const pointerDownCancelled = !fireEvent.pointerDown(sendBtn, { button: 0, cancelable: true });
    expect(pointerDownCancelled).toBe(true);

    // Disconnected keeps compact Send enabled so messages queue for auto-retry on reconnect
    view.rerender(
      <SessionControls
        ws={ws as any}
        connected={false}
        serverId="srv-mob-send"
        activeSession={makeTransportSession({ name: 'transport-mob-send' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect((view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement).disabled).toBe(false);
    view.rerender(
      <SessionControls
        ws={ws as any}
        connected={true}
        serverId="srv-mob-send"
        activeSession={makeTransportSession({ name: 'transport-mob-send' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect((view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement).disabled).toBe(false);

    // Tap compact Send while dictation active -> stops dictation (abort=true) & sends immediately
    fireEvent.click(view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: true });
    expectSendPayload(ws, { sessionName: 'transport-mob-send', text: 'dictated command' });
    // Late trailing interim after send must not repopulate cleared input
    voiceOverlayMock.onResult?.('phantom tail', false);
    expect(input.textContent).toBe('');

    // 4. Typed/dictated text persists after blur (keyboard dismissed) -> compact Send remains enabled, sends cleanly & disappears once empty
    input.textContent = 'send without keyboard';
    fireEvent.input(input);
    act(() => input.blur());
    const dismissedSendBtn = view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement;
    expect(dismissedSendBtn).toBeTruthy();
    expect(dismissedSendBtn.disabled).toBe(false);
    fireEvent.click(dismissedSendBtn);
    expectSendPayload(ws, { sessionName: 'transport-mob-send', text: 'send without keyboard' });
    expect(view.container.querySelector('.btn-send-embedded-compact')).toBeNull();
    expect(view.container.querySelector('.btn-voice-embedded')?.classList.contains('btn-voice-embedded-compact')).toBe(false);

    // 5. Attachment-only while focused on mobile enables compact Send and sends cleanly
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/att.txt' } });
    const file = new File(['hello'], 'att.txt', { type: 'text/plain' });
    fireEvent.drop(input, { dataTransfer: { files: [file], types: ['Files'], dropEffect: 'copy' } });
    await waitFor(() => {
      expect(view.container.querySelector('.attachment-badge')).toBeTruthy();
    });
    fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
    const attSendBtn = view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement;
    expect(attSendBtn).toBeTruthy();
    expect(attSendBtn.disabled).toBe(false);
    fireEvent.click(attSendBtn);
    expect(gatherSendCalls(ws).some((p) => /\/tmp\/att\.txt/.test(String(p.text ?? '')))).toBe(true);

    // 6. Boundary when voice is unavailable and no serverId on mobile -> trailing-1 with Paste only while empty, trailing-2 with Paste + Send when typed
    cleanup();
    voiceOverlayMock.inputAvailable = false;
    try {
      const sendOnly = render(
        <SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'mob-send-only' })} quickData={makeQuickData() as any} />,
      );
      const sendOnlyInput = screen.getByRole('textbox') as HTMLDivElement;
      expect(sendOnly.container.querySelector('.btn-voice-embedded')).toBeNull();
      expect(sendOnly.container.querySelector('.btn-paste-embedded')).toBeTruthy();
      expect(sendOnly.container.querySelector('.btn-send-embedded-compact')).toBeNull();
      expect(sendOnlyInput.classList.contains('controls-input-with-trailing-1')).toBe(true);
      sendOnlyInput.textContent = 'ready';
      fireEvent.input(sendOnlyInput);
      expect(sendOnly.container.querySelector('.btn-send-embedded-compact')).toBeTruthy();
      expect(sendOnlyInput.classList.contains('controls-input-with-trailing-2')).toBe(true);
    } finally {
      voiceOverlayMock.inputAvailable = true;
    }

    // 7. Desktop (1280px) never renders .btn-send-embedded-compact when idle, focused, or typing
    cleanup();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const desktop = render(
      <SessionControls ws={makeWs() as any} serverId="srv-desktop-no-mob-send" activeSession={makeSession()} quickData={makeQuickData() as any} />,
    );
    const desktopInput = screen.getByRole('textbox') as HTMLDivElement;
    expect(desktop.container.querySelector('.btn-send-embedded-compact')).toBeNull();
    act(() => desktopInput.focus());
    expect(desktop.container.querySelector('.btn-send-embedded-compact')).toBeNull();
    desktopInput.textContent = 'desktop text';
    fireEvent.input(desktopInput);
    expect(desktop.container.querySelector('.btn-send-embedded-compact')).toBeNull();
    expect(desktop.container.querySelectorAll('.btn.btn-primary')).toHaveLength(1);
  });

  it('sends on Enter on mobile without a send button', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'run tests';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'run tests',
    });
  });

  it('moves attachment above the delivery toggle when the mobile composer reaches two lines', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-multiline"
        activeSession={makeTransportSession({ name: 'transport-mobile-multiline' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
    input.textContent = 'hello world';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
    expect(container.querySelector('.controls-composer .btn-attachment-embedded')).toBeNull();
    const sideActions = container.querySelector('.composer-mobile-side-actions');
    expect(sideActions).toBeTruthy();
    expect(Array.from(sideActions!.children).map((node) => (node as HTMLElement).className)).toEqual([
      expect.stringContaining('btn-attachment-mobile-stacked'),
      expect.stringContaining('composer-delivery-mode-mobile'),
    ]);
    expect(screen.getAllByTitle('upload_file')).toHaveLength(1);

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const fileInputClick = vi.spyOn(fileInput, 'click');
    fireEvent.click(screen.getByTitle('upload_file'));
    expect(fileInputClick).toHaveBeenCalledOnce();
  });

  it('does not show the mobile expand button while the composer remains one line', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    expect(screen.queryByRole('button', { name: 'expand composer' })).toBeNull();
  });

  it('places the mobile expand button above the quick trigger once the composer reaches two lines', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
    fireEvent.input(input);
    const expandButton = screen.getByRole('button', { name: 'expand composer' });
    expect(expandButton.className).toContain('btn-input-expand-floating');
    fireEvent.click(expandButton);
    expect(container.querySelector('.controls-composer-mobile-expanded')).toBeTruthy();
    expect(container.querySelector('.controls-composer-backdrop')).toBeTruthy();
  });

  it('keeps embedded attachment and hides expand button when styled 16px mobile single-line variance reaches 44px', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-single-line-variance"
        activeSession={makeTransportSession({ name: 'transport-mobile-single-line-variance' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    // 44px on a 16px mobile composer (23.2px lineHeight + 14px vertical padding) is within
    // single-line ascender/subpixel variance and must NOT promote to multiline.
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 44 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
    input.textContent = '你好世界';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();
    expect(container.querySelector('.controls-composer .btn-attachment-embedded')).toBeTruthy();
    expect(container.querySelector('.btn-attachment-mobile-stacked')).toBeNull();
    expect(screen.queryByRole('button', { name: 'expand composer' })).toBeNull();
  });

  it('restores embedded attachment after sending a multiline message clears the styled mobile composer', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    let scrollHeightValue = 60;
    const ws = makeWs();
    const { container } = render(
      <SessionControls
        ws={ws as any}
        serverId="srv-mobile-clear-recover"
        activeSession={makeTransportSession({ name: 'transport-mobile-clear-recover' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    Object.defineProperty(input, 'clientHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    input.textContent = 'line 1\nline 2';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
    expect(container.querySelector('.btn-attachment-mobile-stacked')).toBeTruthy();

    // Even if a post-clear layout still reports elevated container height (e.g. 56px flex/font stretch),
    // an empty styled composer (childNodes.length === 0) recovers embedded attachment.
    scrollHeightValue = 56;
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(input.textContent).toBe('');
    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();
    expect(container.querySelector('.controls-composer .btn-attachment-embedded')).toBeTruthy();
    expect(container.querySelector('.btn-attachment-mobile-stacked')).toBeNull();
    expect(screen.queryByRole('button', { name: 'expand composer' })).toBeNull();
  });

  it('recovers single-line state when clearing text inside expanded fullscreen mobile composer and collapsing', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    let scrollHeightValue = 60;
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-expand-collapse"
        activeSession={makeTransportSession({ name: 'transport-mobile-expand-collapse' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    Object.defineProperty(input, 'clientHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    input.textContent = 'line 1\nline 2';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'expand composer' }));
    expect(container.querySelector('.controls-composer-mobile-expanded')).toBeTruthy();

    // Fullscreen composer has full-height scrollHeight while user deletes back to empty.
    scrollHeightValue = 640;
    input.textContent = '';
    fireEvent.input(input);
    scrollHeightValue = 37;
    fireEvent.click(screen.getByRole('button', { name: 'collapse composer' }));

    expect(container.querySelector('.controls-composer-mobile-expanded')).toBeNull();
    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();
    expect(container.querySelector('.controls-composer .btn-attachment-embedded')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'expand composer' })).toBeNull();
  });

  it('keeps mobileComposerMultiline disabled when window.innerWidth > 640', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-desktop-no-multiline"
        activeSession={makeTransportSession({ name: 'transport-desktop-no-multiline' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 60 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 60 });
    input.textContent = 'line 1\nline 2';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();
    expect(container.querySelector('.btn-attachment-mobile-stacked')).toBeNull();
    expect(screen.queryByRole('button', { name: 'expand composer' })).toBeNull();
  });

  it('renders menu button (⋯)', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    // The ⋯ menu button has title from t('session.actions') → 'actions'
    const menuBtn = screen.getByTitle('actions');
    expect(menuBtn).toBeDefined();
  });

  it('only shows the scan sweep while the session is visually running', () => {
    const idleView = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ state: 'idle' })}
        activeThinking={true}
        quickData={makeQuickData() as any}
      />,
    );
    expect(idleView.container.querySelector('.controls-wrapper-running')).toBeNull();
    idleView.unmount();

    const runningView = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ state: 'running' })}
        activeThinking={false}
        quickData={makeQuickData() as any}
      />,
    );
    expect(runningView.container.querySelector('.controls-wrapper-running')).toBeTruthy();
  });

  it('send button is disabled when input is empty', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const sendBtn = screen.getByRole('button', { name: /send/i });
    expect((sendBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it('send button is enabled when input has text', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    // contenteditable: set textContent and fire input event
    input.textContent = 'hello';
    fireEvent.input(input);
    const sendBtn = screen.getByRole('button', { name: /send/i });
    expect((sendBtn as HTMLButtonElement).disabled).toBe(false);
  });

  it('clicking send calls ws.sendSessionCommand with correct args', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'run tests';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledOnce();
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'run tests',
    });
  });

  it('defaults every transport composer to append and persists an account-wide queue override', async () => {
    const ws = makeWs();
    const firstView = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({ name: 'transport-compose', state: 'idle' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const appendToggle = screen.getByRole('button', {
      name: 'Append: Add to the current reply at the next safe boundary',
    });
    expect(appendToggle.getAttribute('aria-pressed')).toBe('true');

    input.textContent = 'append by default';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    const first = gatherSendCalls(ws)[0];
    expect(first).toMatchObject({
      sessionName: 'transport-compose',
      text: 'append by default',
      deliveryMode: 'append',
    });

    fireEvent.click(appendToggle);
    await waitFor(() => expect(saveUserPrefMock).toHaveBeenCalledWith('composer.delivery_mode', 'queue'));
    const queueToggle = screen.getByRole('button', {
      name: 'Queue: Wait until the current reply finishes',
    });
    expect(queueToggle.getAttribute('aria-pressed')).toBe('false');
    input.textContent = 'ordinary FIFO';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(gatherSendCalls(ws)[1]).toMatchObject({
      sessionName: 'transport-compose',
      text: 'ordinary FIFO',
      deliveryMode: 'queue',
    });

    firstView.unmount();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeTransportSession({ name: 'different-sub-session', state: 'idle' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByRole('button', {
      name: 'Queue: Wait until the current reply finishes',
    })).toBeTruthy();
  });

  it('does not apply composer append mode to SDK-native slash commands', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({ name: 'transport-command', state: 'idle' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const commands = ['/compact', '/clear', '/handoff', '/help', '/model gpt-5.4', '/fast on'];
    for (const cmd of commands) {
      input.textContent = cmd;
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /send/i }));
    }

    const payloads = gatherSendCalls(ws);
    expect(payloads).toHaveLength(commands.length);
    for (const [idx, cmd] of commands.entries()) {
      expect(payloads[idx]).toMatchObject({ sessionName: 'transport-command', text: cmd });
      expect(payloads[idx]).not.toHaveProperty('deliveryMode');
    }
  });

  it('applies composer append mode to messages starting with Unix file paths', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({ name: 'transport-path-append', state: 'streaming' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const samples = [
      '/www/ztx-new/secrets/admin-credentials.json 下载到本机',
      '/tmp/test.log check',
      '/foo.json inspect',
      '//unc/path read',
    ];
    for (const text of samples) {
      input.textContent = text;
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter' });
    }

    const payloads = gatherSendCalls(ws);
    expect(payloads).toHaveLength(samples.length);
    for (const [idx, text] of samples.entries()) {
      expect(payloads[idx]).toMatchObject({
        sessionName: 'transport-path-append',
        text,
        deliveryMode: 'append',
      });
    }
  });

  it('shows optimistic queue entry in Queue mode for Unix paths while still skipping slash commands', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({ name: 'transport-path-queue', state: 'streaming' })}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', {
      name: 'Append: Add to the current reply at the next safe boundary',
    }));
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = '/www/ztx-new/secrets/admin-credentials.json 下载到本机';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('/www/ztx-new/secrets/admin-credentials.json 下载到本机')).toBeTruthy();

    input.textContent = '/compact';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByText('/compact')).toBeNull();
  });

  it('generates a distinct commandId for each send', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = 'first';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    input.textContent = 'second';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledTimes(2);
    const firstPayload = ws.sendSessionCommandUrgent.mock.calls[0]?.[1] as { commandId?: string };
    const secondPayload = ws.sendSessionCommandUrgent.mock.calls[1]?.[1] as { commandId?: string };
    expect(firstPayload.commandId).toEqual(expect.any(String));
    expect(secondPayload.commandId).toEqual(expect.any(String));
    expect(firstPayload.commandId).not.toBe(secondPayload.commandId);
  });

  it('sends the selected non-English UI locale with the supervised task message', () => {
    mockI18n.language = 'zh-CN';
    mockI18n.resolvedLanguage = 'zh-CN';
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'localized-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = '修复并验证审计流程';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(gatherSendCalls(ws)[0]).toMatchObject({ uiLocale: 'zh-CN' });
  });

  it('sends an advanced p2p workflow envelope when config mode is used', async () => {
    const ws = makeWs();
    getUserPrefMock.mockImplementation(async (key: unknown) => {
      if (typeof key === 'string' && key.startsWith('p2p_session_config:')) {
        return JSON.stringify({
          sessions: {
            'deck_sub_abc': { enabled: true, mode: 'review' },
          },
          rounds: 3,
          advancedPresetKey: 'openspec',
          advancedRounds: TEST_OPENSPEC_ADVANCED_ROUNDS,
          advancedRunTimeoutMinutes: 45,
          contextReducer: {
            mode: 'clone_sdk_session',
            templateSession: 'deck_sub_abc',
          },
        });
      }
      return null;
    });

    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
      />,
    );
    await flushAsync();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('mock-select-all-config'));

    input.textContent = `${input.textContent} ship it`;
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));

    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'ship it',
      p2pAtTargets: [
        { session: '__all__', mode: 'config' },
      ],
      p2pSessionConfig: {
        'deck_sub_abc': { enabled: true, mode: 'review' },
      },
      p2pRounds: 3,
      p2pLocale: 'en',
    });
    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent).not.toHaveProperty('p2pWorkflowLaunchEnvelope');
    expect(sent).not.toHaveProperty('p2pAdvancedPresetKey');
    expect(sent).not.toHaveProperty('p2pAdvancedRounds');
    expect(sent).not.toHaveProperty('p2pAdvancedRunTimeoutMinutes');
    expect(sent).not.toHaveProperty('p2pContextReducer');
  });

  it('inserts an annotated controlled-node reference from the @ picker', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('mock-select-machine'));

    expect(execCommandMock).toHaveBeenCalledWith(
      'insertText',
      false,
      '^^(office-pc)-(Office PC)',
    );
    expect(readComposerElementText(input)).toBe('^^(office-pc)-(Office PC)');
    expect(input.querySelector('.composer-token-chip.chat-remote-desktop-chip')).toBeTruthy();
  });

  it('keeps the p2p button in solo mode after triggering a combo from the dropdown', async () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    await flushAsync();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'run combo';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));

    expect(screen.getByText('combo_send_confirm_title')).toBeDefined();
    expect(screen.getAllByRole('button', { name: /^send$/i }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: /^team$/i })).toBeDefined();
  });

  it('asks for confirmation before directly sending from a combo dropdown item', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'run combo';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));

    expect(screen.getByText('combo_send_confirm_title')).toBeDefined();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /^send$/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /^team$/i })).toBeDefined();
  });

  it('blocks combo sends that only contain routing markup and shows a warning', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@@all(audit>plan)';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));

    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
    expect(screen.getByText('combo_empty_message_warning')).toBeDefined();
  });

  it('disables combo modes when no participants are configured', async () => {
    getUserPrefMock.mockImplementation(async (key: unknown) => {
      if (typeof key === 'string' && key.startsWith('p2p_session_config:')) {
        return JSON.stringify({
          sessions: {
            'deck_sub_abc': { enabled: false, mode: 'audit' },
          },
          rounds: 3,
        });
      }
      return null;
    });

    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));

    expect(screen.getByText('combo_requires_participants_hint')).toBeDefined();
    const comboBtn = screen.getByRole('button', { name: /mode_audit→mode_review→mode_plan/i }) as HTMLButtonElement;
    expect(comboBtn.disabled).toBe(true);
    expect(comboBtn.title).toBe('combo_requires_participants_hint');
  });

  it('applies P2P config preference events without refetching', async () => {
    let prefValue = JSON.stringify({
      sessions: {
        'deck_sub_abc': { enabled: false, mode: 'audit' },
      },
      rounds: 3,
    });
    getUserPrefMock.mockImplementation(async (key: unknown) => {
      if (typeof key === 'string' && key.startsWith('p2p_session_config:')) {
        return prefValue;
      }
      return null;
    });

    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();
    const initialFetches = getUserPrefMock.mock.calls.filter(([key]) => key === 'p2p_session_config:my-session').length;

    prefValue = JSON.stringify({
      sessions: {
        'deck_sub_abc': { enabled: true, mode: 'review' },
      },
      rounds: 3,
    });
    window.dispatchEvent(new CustomEvent('imcodes:user-pref-changed', {
      detail: { key: 'p2p_session_config:my-session', value: prefValue },
    }));
    await flushAsync();
    const currentFetches = getUserPrefMock.mock.calls.filter(([key]) => key === 'p2p_session_config:my-session').length;
    expect(currentFetches).toBe(initialFetches);
  });

  it('loads P2P config from a server-scoped preference key when a server is selected', async () => {
    getUserPrefMock.mockResolvedValue(null);
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'my-session' })}
        serverId="srv-one"
        quickData={makeQuickData() as any}
      />,
    );

    await flushAsync();

    expect(getUserPrefMock).toHaveBeenCalledWith('p2p_session_config:srv-one:my-session');
  });

  it('syncs loaded P2P config into daemon authority on mount', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);

    await flushAsync();
    await waitFor(() => {
      expect(ws.send).toHaveBeenCalledWith({
        type: P2P_CONFIG_MSG.SAVE,
        requestId: expect.any(String),
        scopeSession: 'my-session',
        config: {
          sessions: {
            deck_sub_abc: { enabled: true, mode: 'audit' },
          },
          rounds: 3,
        },
      });
    });
  });

  it('re-sends the current P2P config when the daemon reconnects', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);

    await flushAsync();
    await waitFor(() => expect(ws.send).toHaveBeenCalledTimes(1));

    ws.emit({ type: DAEMON_MSG.RECONNECTED });

    await waitFor(() => expect(ws.send).toHaveBeenCalledTimes(2));
    expect(ws.send).toHaveBeenLastCalledWith({
      type: P2P_CONFIG_MSG.SAVE,
      requestId: expect.any(String),
      scopeSession: 'my-session',
      config: {
        sessions: {
          deck_sub_abc: { enabled: true, mode: 'audit' },
        },
        rounds: 3,
      },
    });
  });

  it('only shows solo plus combo items in the p2p dropdown', async () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));

    expect(screen.getByText('Team')).toBeDefined();
    expect(screen.queryByText(/^mode_audit$/i)).toBeNull();
    expect(screen.queryByText(/^mode_review$/i)).toBeNull();
    expect(screen.queryByText(/^mode_plan$/i)).toBeNull();
    expect(screen.queryByText(/^mode_brainstorm$/i)).toBeNull();
    expect(screen.queryByText(/^mode_discuss$/i)).toBeNull();
    expect(screen.queryByText(/^mode_config$/i)).toBeNull();
    expect(screen.queryByText(/^mode_audit→mode_plan$/i)).toBeNull();
    expect(screen.queryByText(/^mode_review→mode_plan$/i)).toBeNull();
    expect(screen.getByText(/mode_audit→mode_review→mode_plan/i)).toBeDefined();
    expect(screen.queryByTestId('p2p-dropdown-tab-workflows')).toBeNull();
  });

  it('puts the global rounds selector at the top of the P2P dropdown and saves changes', async () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));

    const menu = screen.getByTestId('p2p-dropdown');
    const rounds = within(menu).getByTestId('p2p-dropdown-rounds');
    const solo = within(menu).getByRole('button', { name: /solo_hint$/i });
    expect(rounds.compareDocumentPosition(solo) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(within(rounds).getByTestId('p2p-dropdown-round-2'));
    await flushAsync();

    expect(saveUserPrefMock).toHaveBeenCalledWith(
      'p2p_session_config:my-session',
      expect.stringContaining('"rounds":2'),
    );
  });

  it('updates the p2p dropdown when custom combos are created without a page refresh', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    const { P2pConfigPanel } = await import('../../src/components/P2pConfigPanel.js');
    render(
      <P2pConfigPanel
        sessions={[{ name: 'my-session', agentType: 'claude-code', state: 'idle' }]}
        subSessions={[]}
        activeSession="my-session"
        onClose={() => {}}
        onSave={() => {}}
      />,
    );
    await flushAsync();

    fireEvent.click(screen.getAllByRole('button', { name: 'combo_label' }).at(-1)!);
    fireEvent.click(screen.getByText('+mode_brainstorm'));
    fireEvent.click(screen.getByText('+mode_review'));
    fireEvent.click(screen.getByText('✓'));
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    expect(screen.getAllByText(/mode_brainstorm→mode_review/i).length).toBeGreaterThanOrEqual(1);
  });

  it('remembers skipping combo confirmation across later dropdown combo sends', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'first combo';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));

    const dialog = screen.getByText('combo_send_confirm_title').closest('.dialog') as HTMLElement;
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(within(dialog).getByRole('button', { name: /^send$/i }));

    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'first combo',
      p2pAtTargets: [
        { session: '__all__', mode: 'config' },
      ],
      p2pMode: 'audit>review>plan',
      p2pSessionConfig: {
        deck_sub_abc: { enabled: true, mode: 'audit' },
      },
      p2pRounds: 3,
      p2pLocale: 'en',
    });
    expect(saveUserPrefMock).toHaveBeenCalledWith('p2p_combo_direct_send_skip_confirm', true);

    input.textContent = 'second combo';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));

    expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
    expectLastSendPayload(ws, {
      sessionName: 'my-session',
      text: 'second combo',
      p2pAtTargets: [
        { session: '__all__', mode: 'config' },
      ],
      p2pMode: 'audit>review>plan',
      p2pSessionConfig: {
        deck_sub_abc: { enabled: true, mode: 'audit' },
      },
      p2pRounds: 3,
      p2pLocale: 'en',
    });
  });

  it('clicking a combo dropdown item sends immediately once confirmation is accepted', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'direct combo';
    fireEvent.input(input);

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));

    const dialog = screen.getByText('combo_send_confirm_title').closest('.dialog') as HTMLElement;
    fireEvent.click(within(dialog).getByRole('button', { name: /^send$/i }));

    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'direct combo',
      p2pAtTargets: [
        { session: '__all__', mode: 'config' },
      ],
      p2pMode: 'audit>review>plan',
      p2pSessionConfig: {
        deck_sub_abc: { enabled: true, mode: 'audit' },
      },
      p2pRounds: 3,
      p2pLocale: 'en',
    });
  });

  it('opens combo settings from the bottom of the solo combo dropdown', async () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));

    const menu = document.querySelector('.menu-dropdown-p2p') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: 'settings_button' }));
    await flushAsync();

    expect(screen.getByText('+mode_brainstorm')).toBeDefined();
  });

  it('lists openspec changes and appends the selected reference to the input', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));

    expect(ws.fsListDir).toHaveBeenNthCalledWith(1, '/repo/openspec/changes', false, false);

    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'archive', path: '/repo/openspec/changes/archive', isDir: true, hidden: false },
        { name: 'change-b', path: '/repo/openspec/changes/change-b', isDir: true, hidden: false },
        { name: 'change-c', path: '/repo/openspec/changes/change-c', isDir: true, hidden: false },
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        { name: 'README.md', path: '/repo/openspec/changes/README.md', isDir: false, hidden: false },
      ],
    });
    await flushAsync();

    const changeButton = screen.getByRole('button', { name: 'change-a' });
    expect(changeButton.textContent).toContain('@');
    expect(changeButton.textContent).not.toContain('1/2');
    expect(ws.fsListDir).toHaveBeenNthCalledWith(2, '/repo/openspec/changes', false, false, { includeOpenSpecTaskStats: true });

    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-b', path: '/repo/openspec/changes/change-b', isDir: true, hidden: false, openSpecTaskStats: { total: 3, checked: 3, unchecked: 0 } },
        { name: 'change-c', path: '/repo/openspec/changes/change-c', isDir: true, hidden: false, openSpecTaskStats: { total: 0, checked: 0, unchecked: 0 } },
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false, openSpecTaskStats: { total: 2, checked: 1, unchecked: 1 } },
      ],
    });
    await flushAsync();

    expect(changeButton.textContent).toContain('1/2');
    expect(screen.getByText('3/3')).toBeDefined();
    expect(screen.getByText('No tasks')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'archive' })).toBeNull();

    fireEvent.click(changeButton);

    expect(screen.getByRole('textbox').textContent).toBe('@openspec/changes/change-a');
  });

  it('renders cached OpenSpec task stats immediately while refreshing task stats in the background', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false, openSpecTaskStats: { total: 2, checked: 1, unchecked: 1 } },
      ],
    });
    await flushAsync();

    expect(screen.getByRole('button', { name: 'change-a' }).textContent).toContain('1/2');

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    await flushAsync();

    expect(screen.getByRole('button', { name: 'change-a' }).textContent).toContain('1/2');
    expect(screen.getByText('loading')).toBeDefined();
    expect(ws.fsListDir).toHaveBeenLastCalledWith('/repo/openspec/changes', false, false);

    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    expect(screen.getByRole('button', { name: 'change-a' }).textContent).toContain('1/2');
    expect(ws.fsListDir).toHaveBeenLastCalledWith('/repo/openspec/changes', false, false, { includeOpenSpecTaskStats: true });
  });

  it('dispatches OpenSpec Auto Deliver prompt to Brain via session.send, opens Task Console, and shows toast', async () => {
    const ws = makeWs();
    const onOpenTaskConsole = vi.fn();
    const onSuccessToast = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
        onOpenTaskConsole={onOpenTaskConsole}
        onSuccessToast={onSuccessToast}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    expect(screen.getByTestId('openspec-auto-launcher')).toBeDefined();
    expect(screen.getByRole('textbox').textContent).toBe('');

    fireEvent.click(screen.getByTestId('openspec-auto-commit-push-checkbox'));
    fireEvent.click(screen.getByTestId('openspec-auto-dispatch-btn'));

    const sentCalls = gatherSendCalls(ws);
    expect(sentCalls.length).toBeGreaterThanOrEqual(1);
    const sentPrompt = String(sentCalls[0]?.text ?? '');
    expect(sentPrompt).toContain('pair_create');
    expect(sentPrompt).toContain('openspec/changes/change-a/');
    expect(sentPrompt).toContain('dependsOn');
    expect(sentPrompt).toContain('cron_create_self');
    expect(sentPrompt).toContain('completionPolicy="until_complete"');
    expect(sentPrompt).toContain('pair_close');
    expect(sentPrompt).toContain('cron_cancel_self');
    expect(sentPrompt).toContain('commit and push');
    expect(sentPrompt).not.toContain('openspec_auto_deliver');
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'openspec_auto_deliver.launch' }));
    expect(onOpenTaskConsole).toHaveBeenCalledTimes(1);
    expect(onSuccessToast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('openspec-auto-launcher')).toBeNull();
  });

  it('dispatches OpenSpec Auto Deliver as an independent session.send while editing a queued transport message', async () => {
    const ws = makeWs();
    const onOpenTaskConsole = vi.fn();
    const onSuccessToast = vi.fn();
    const runningSession = makeSession({
      name: 'qwen-session',
      projectDir: '/repo',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessages: ['queued send'],
      transportPendingMessageEntries: [
        { clientMessageId: 'msg-1', text: 'queued send' },
      ],
    });
    render(
      <SessionControls
        ws={ws as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
        serverId="srv-1"
        onOpenTaskConsole={onOpenTaskConsole}
        onSuccessToast={onSuccessToast}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /edit/i }));
    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.textContent).toBe('queued send');
    input.textContent = 'draft edit in progress';
    fireEvent.input(input);

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    fireEvent.click(screen.getByTestId('openspec-auto-dispatch-btn'));

    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.edit_queued_message',
    }));
    const sentCalls = gatherSendCalls(ws);
    expect(sentCalls).toHaveLength(1);
    expect(String(sentCalls[0]?.text ?? '')).toContain('openspec/changes/change-a/');
    expect(input.textContent).toBe('draft edit in progress');
    expect(onOpenTaskConsole).toHaveBeenCalledTimes(1);
    expect(onSuccessToast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('openspec-auto-launcher')).toBeNull();
  });

  it('keeps OpenSpec Auto Deliver launcher open and reports error when local send is rejected', async () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('socket closed');
    });
    const onOpenTaskConsole = vi.fn();
    const onSuccessToast = vi.fn();
    const onErrorToast = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
        onOpenTaskConsole={onOpenTaskConsole}
        onSuccessToast={onSuccessToast}
        onErrorToast={onErrorToast}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    fireEvent.click(screen.getByTestId('openspec-auto-dispatch-btn'));

    expect(screen.getByTestId('openspec-auto-launcher')).toBeTruthy();
    expect(onOpenTaskConsole).not.toHaveBeenCalled();
    expect(onSuccessToast).not.toHaveBeenCalled();
    expect(onErrorToast).toHaveBeenCalledWith('Launch failed');
  });

  it('keeps launcher open while HTTP fallback is pending, keeps it retryable on 503, and closes only after HTTP succeeds', async () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('socket closed');
    });
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    sendSessionViaHttpMock
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSecond = resolve; }));
    const onOpenTaskConsole = vi.fn();
    const onSuccessToast = vi.fn();
    const onErrorToast = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
        onOpenTaskConsole={onOpenTaskConsole}
        onSuccessToast={onSuccessToast}
        onErrorToast={onErrorToast}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    const dispatchBtn = screen.getByTestId('openspec-auto-dispatch-btn') as HTMLButtonElement;
    fireEvent.click(dispatchBtn);

    // Pending: launcher remains open, button disabled, no premature success/jump/error
    expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('openspec-auto-launcher')).toBeTruthy();
    expect(dispatchBtn.disabled).toBe(true);
    expect(onOpenTaskConsole).not.toHaveBeenCalled();
    expect(onSuccessToast).not.toHaveBeenCalled();
    expect(onErrorToast).not.toHaveBeenCalled();

    // 503 failure: launcher stays open and re-enables for retry, error toast fires, no success/jump
    rejectFirst(new Error('http 503'));
    await flushAsync();
    expect(screen.getByTestId('openspec-auto-launcher')).toBeTruthy();
    expect(dispatchBtn.disabled).toBe(false);
    expect(onOpenTaskConsole).not.toHaveBeenCalled();
    expect(onSuccessToast).not.toHaveBeenCalled();
    expect(onErrorToast).toHaveBeenCalledWith('Launch failed');

    // Retry while pending -> still open and disabled
    onErrorToast.mockClear();
    fireEvent.click(dispatchBtn);
    expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('openspec-auto-launcher')).toBeTruthy();
    expect(dispatchBtn.disabled).toBe(true);
    expect(onOpenTaskConsole).not.toHaveBeenCalled();
    expect(onSuccessToast).not.toHaveBeenCalled();

    // HTTP success -> closes launcher, opens Task Console, shows success toast
    resolveSecond();
    await flushAsync();
    expect(screen.queryByTestId('openspec-auto-launcher')).toBeNull();
    expect(onOpenTaskConsole).toHaveBeenCalledTimes(1);
    expect(onSuccessToast).toHaveBeenCalledTimes(1);
    expect(onErrorToast).not.toHaveBeenCalled();
  });

  it.each(['resolve', 'reject'] as const)(
    'ignores delayed OpenSpec HTTP fallback %s after unmounting session A and mounting session B',
    async (settlement) => {
      const ws = makeWs();
      ws.sendSessionCommandUrgent.mockImplementation(() => {
        throw new Error('socket closed');
      });
      let resolveHttp!: () => void;
      let rejectHttp!: (err: Error) => void;
      sendSessionViaHttpMock.mockImplementationOnce(
        () => new Promise<void>((resolve, reject) => {
          resolveHttp = resolve;
          rejectHttp = reject;
        }),
      );
      const onOpenTaskConsole = vi.fn();
      const onSuccessToast = vi.fn();
      const onErrorToast = vi.fn();

      const viewA = render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'deck_a_brain', projectDir: '/repo-a', agentType: 'codex' })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
          onOpenTaskConsole={onOpenTaskConsole}
          onSuccessToast={onSuccessToast}
          onErrorToast={onErrorToast}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo-a/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo-a/openspec/changes/change-a', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
      fireEvent.click(screen.getByTestId('openspec-auto-dispatch-btn'));
      expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1);

      // Simulate SessionPane unmounting session A and mounting session B
      viewA.unmount();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'deck_b_brain', projectDir: '/repo-b', agentType: 'codex' })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
          onOpenTaskConsole={onOpenTaskConsole}
          onSuccessToast={onSuccessToast}
          onErrorToast={onErrorToast}
        />,
      );

      if (settlement === 'resolve') resolveHttp();
      else rejectHttp(new Error('http 503'));
      await flushAsync();

      expect(onOpenTaskConsole).not.toHaveBeenCalled();
      expect(onSuccessToast).not.toHaveBeenCalled();
      expect(onErrorToast).not.toHaveBeenCalled();
    },
  );

  it('invalidates a pending OpenSpec HTTP fallback when the outer OpenSpec dropdown closes', async () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('socket closed');
    });
    let resolveHttp!: () => void;
    sendSessionViaHttpMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        resolveHttp = resolve;
      }),
    );
    const onOpenTaskConsole = vi.fn();
    const onSuccessToast = vi.fn();
    const onErrorToast = vi.fn();

    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
        onOpenTaskConsole={onOpenTaskConsole}
        onSuccessToast={onSuccessToast}
        onErrorToast={onErrorToast}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    fireEvent.click(screen.getByTestId('openspec-auto-dispatch-btn'));
    expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1);

    // Outer close (outside mousedown) bypasses launcher's own onClose.
    // Settle HTTP immediately after DOM commit without flushing passive effects first.
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('openspec-auto-launcher')).toBeNull();

    resolveHttp();
    await flushAsync();

    expect(onOpenTaskConsole).not.toHaveBeenCalled();
    expect(onSuccessToast).not.toHaveBeenCalled();
    expect(onErrorToast).not.toHaveBeenCalled();
  });

    it('opens an openspec change folder in the file browser and can insert files from it', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'archive', path: '/repo/openspec/changes/archive', isDir: true, hidden: false },
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    expect(screen.queryByRole('button', { name: 'archive' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'pinned_repo' }));

    const browser = await screen.findByTestId('mock-file-browser');
    expect(browser.getAttribute('data-initial-path')).toBe('/repo/openspec/changes/change-a');
    expect(browser.getAttribute('data-mode')).toBe('file-multi');
    expect(browser.getAttribute('data-default-tab')).toBe('files');
    expect(browser.getAttribute('data-changes-root-path')).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'mock-file-confirm' }));

    expect(screen.getByRole('textbox').textContent).toBe('@openspec/changes/change-a/proposal.md');
    expect(screen.queryByTestId('mock-file-browser')).toBeNull();
  });

  it('does not leave openspec changes loading when the list request cannot be sent', async () => {
    const ws = makeWs();
    ws.fsListDir.mockImplementation(() => {
      throw new Error('WebSocket not connected');
    });
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));

    expect(screen.queryByText('loading')).toBeNull();
    expect(screen.getByText('openspec_unavailable')).toBeDefined();
    expect(screen.getByRole('button', { name: 'propose_action' })).toBeDefined();
  });

  it('times out openspec changes loading if the daemon never responds', async () => {
    vi.useFakeTimers();
    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      expect(screen.getByText('loading')).toBeDefined();

      await act(async () => {
        vi.advanceTimersByTime(OPENSPEC_LIST_REQUEST_TIMEOUT_MS);
      });

      expect(screen.queryByText('loading')).toBeNull();
      expect(screen.getByText('openspec_timeout')).toBeDefined();
      expect(screen.getByRole('button', { name: 'propose_action' })).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('inserts an openspec implementation-audit prompt without sending immediately', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));
    fireEvent.click(screen.getByRole('button', { name: 'audit_implementation_action' }));

    expect(screen.getByRole('textbox').textContent).toBe('audit implementation @openspec/changes/change-a, fix code gaps and update openspec files');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('inserts an openspec spec-audit prompt without sending immediately', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));
    fireEvent.click(screen.getByRole('button', { name: 'audit_spec_action' }));

    expect(screen.getByRole('textbox').textContent).toBe('audit spec @openspec/changes/change-a, update proposal design specs and tasks');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('inserts an openspec implement prompt without sending immediately', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'implement_action' }));

    expect(screen.getByRole('textbox').textContent).toBe('implement @openspec/changes/change-a, keep openspec artifacts aligned while coding');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('sends an openspec achieve prompt directly', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'achieve_action' }));

    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'complete @openspec/changes/change-a, update proposal design specs tasks and archive if done',
    });
  });

  it('inserts an openspec propose-from-discussion prompt without sending immediately', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    fireEvent.click(screen.getByRole('button', { name: 'propose_action' }));
    fireEvent.click(screen.getByRole('button', { name: 'propose_from_discussion_action' }));

    expect(screen.getByRole('textbox').textContent).toBe('generate openspec change from recent discussion and write proposal design specs tasks');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('inserts an openspec propose-from-description prompt without sending immediately', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    fireEvent.click(screen.getByRole('button', { name: 'propose_action' }));
    fireEvent.click(screen.getByRole('button', { name: 'propose_from_description_action' }));

    expect(screen.getByRole('textbox').textContent).toBe('generate openspec change from description below and write proposal design specs tasks');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('OpenSpec Execute dropdown pins the saved template, lists eligible sessions, sets/clears the preference, and dispatches the OpenSpec prompt to the chosen session', async () => {
    const ws = makeWs();
    // Saved per-project execution template for serverId "srv-exec" → the worker
    // sub-session "deck_sub_pinned". The dropdown must PIN it first.
    getUserPrefMock.mockImplementation(async (key: unknown) => {
      if (key === 'exec_routing.template:srv-exec') return 'deck_sub_pinned';
      return null;
    });

    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        serverId="srv-exec"
        sessions={[
          makeSession({ name: 'my-session', role: 'w1', agentType: 'codex' }),
          // Main/brain session is excluded from the Execute selector.
          mainSession,
        ]}
        subSessions={[
          { sessionName: 'deck_sub_pinned', type: 'codex', label: 'pinned', state: 'idle', parentSession: 'my-session', executionTemplateEligible: true },
          { sessionName: 'deck_sub_other', type: 'codex', label: 'other', state: 'idle', parentSession: 'my-session', executionTemplateEligible: true },
          // Ineligible sub-session — must NOT appear.
          { sessionName: 'deck_sub_blocked', type: 'codex', label: 'blocked', state: 'idle', parentSession: 'my-session', executionTemplateEligible: false },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    await flushAsync();

    // Open the OpenSpec panel with a single change. Execute is now a per-change
    // row action, so the trigger lives inside that change's row.
    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    // Open the change row's Execute dropdown (per-change trigger + menu).
    const row = screen.getByTestId('openspec-change-row-change-a');
    fireEvent.click(within(row).getByTestId('openspec-execute-trigger-change-a'));
    const menu = screen.getByTestId('openspec-execute-menu-change-a');

    // Pinned saved template appears FIRST as a dispatch item.
    const pinned = within(menu).getByTestId('openspec-execute-pinned');
    expect(pinned).toBeDefined();
    const dispatchButtons = menu.querySelectorAll('[data-testid^="openspec-execute-session-"], [data-testid="openspec-execute-pinned"]');
    expect(dispatchButtons[0]).toBe(pinned);

    // Eligible non-current/non-main sessions are listed; the pinned one is not
    // duplicated below, and the ineligible/main sessions are excluded.
    expect(within(menu).getByTestId('openspec-execute-session-deck_sub_other')).toBeDefined();
    expect(within(menu).queryByTestId('openspec-execute-session-deck_sub_pinned')).toBeNull();
    expect(within(menu).queryByTestId('openspec-execute-session-deck_sub_blocked')).toBeNull();
    expect(within(menu).queryByTestId('openspec-execute-session-deck_my-project_brain')).toBeNull();

    // Choosing the pinned session dispatches THIS change's OpenSpec implement
    // prompt to it (and closes the panel). Cross-session routing must NOT inject
    // into the composer.
    fireEvent.click(pinned);
    expect(ws.sendSessionMessage).toHaveBeenCalledWith(
      'deck_sub_pinned',
      'implement @openspec/changes/change-a, keep openspec artifacts aligned while coding',
    );
    expect(screen.getByRole('textbox').textContent).toBe('');

    // Re-open the OpenSpec panel, then the row's Execute submenu, and set a
    // DIFFERENT session as the shared default → persists the SAME per-project
    // execution-template preference (no OpenSpec-only key).
    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();
    fireEvent.click(within(screen.getByTestId('openspec-change-row-change-a')).getByTestId('openspec-execute-trigger-change-a'));
    fireEvent.click(screen.getByTestId('openspec-execute-set-deck_sub_other'));
    await flushAsync();
    expect(saveUserPrefMock).toHaveBeenCalledWith('exec_routing.template:srv-exec', 'deck_sub_other');

    // Re-open the Execute submenu and CLEAR the default (allowed HERE, unlike
    // the generic dropdown) → writes the empty sentinel to the SAME key.
    fireEvent.click(within(screen.getByTestId('openspec-change-row-change-a')).getByTestId('openspec-execute-trigger-change-a'));
    fireEvent.click(screen.getByTestId('openspec-execute-clear'));
    await flushAsync();
    expect(saveUserPrefMock).toHaveBeenCalledWith('exec_routing.template:srv-exec', '');
  });

  it('OpenSpec Execute dropdown dispatches to a non-default eligible session for the current change', async () => {
    const ws = makeWs();
    getUserPrefMock.mockResolvedValue(null); // no saved default

    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        serverId="srv-exec"
        sessions={[makeSession({ name: 'my-session', role: 'w1', agentType: 'codex' })]}
        subSessions={[
          { sessionName: 'deck_sub_worker', type: 'codex', label: 'worker', state: 'idle', parentSession: 'my-session', executionTemplateEligible: true },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-z', path: '/repo/openspec/changes/change-z', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    const row = screen.getByTestId('openspec-change-row-change-z');
    fireEvent.click(within(row).getByTestId('openspec-execute-trigger-change-z'));
    const menu = screen.getByTestId('openspec-execute-menu-change-z');
    // No saved default → no pinned item.
    expect(within(menu).queryByTestId('openspec-execute-pinned')).toBeNull();

    fireEvent.click(within(menu).getByTestId('openspec-execute-session-deck_sub_worker'));
    expect(ws.sendSessionMessage).toHaveBeenCalledWith(
      'deck_sub_worker',
      'implement @openspec/changes/change-z, keep openspec artifacts aligned while coding',
    );
  });

  it('shows openspec propose even when there are no existing changes', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [],
    });
    await flushAsync();

    expect(screen.getByRole('button', { name: 'propose_action' })).toBeDefined();
  });

  it('shows OpenSpec to a shared participant using the owner project path', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv-shared"
        activeSession={makeSession({
          name: 'deck_shared_brain',
          projectDir: '/owner/project',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          sharedState: { effectiveRole: 'participant', status: 'active' },
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));

    expect(ws.fsListDir).toHaveBeenCalledWith(
      '/owner/project/openspec/changes',
      false,
      false,
    );
  });

  it('limits openspec dropdown height to the visible space above the trigger', async () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect() {
      const el = this as HTMLElement;
      if (el.getAttribute('title') === 'OpenSpec changes') {
        return {
          x: 0, y: 0, top: 220, left: 0, right: 120, bottom: 252, width: 120, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      return {
        x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
        toJSON() { return {}; },
      } as DOMRect;
    });

    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));

      const dropdown = document.querySelector('.menu-dropdown-openspec') as HTMLElement;
      expect(dropdown.style.position).toBe('fixed');
      expect(dropdown.style.bottom).toBe('584px');
      expect(dropdown.style.maxHeight).toBe('208px');
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('raises openspec dropdowns above surrounding cards on desktop', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    const dropdown = document.querySelector('.menu-dropdown-openspec') as HTMLElement;
    expect(dropdown).toBeTruthy();
    expect(dropdown.style.position).toBe('fixed');
    expect(dropdown.style.zIndex).toBe('2147483646');

    fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));

    const submenu = document.querySelector('.openspec-submenu') as HTMLElement;
    expect(submenu).toBeTruthy();
    expect(submenu.style.position).toBe('fixed');
    expect(submenu.style.zIndex).toBe('2147483647');
    expect(within(submenu).getByRole('button', { name: 'audit_implementation_action' })).toBeDefined();
    expect(within(submenu).getByRole('button', { name: 'audit_spec_action' })).toBeDefined();
  });

  it('keeps the desktop openspec audit submenu open when clicking inside the portal submenu', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));

    const submenu = document.querySelector('.openspec-submenu') as HTMLElement;
    expect(submenu).toBeTruthy();

    fireEvent.mouseDown(within(submenu).getByRole('button', { name: 'audit_implementation_action' }));

    expect(document.querySelector('.openspec-submenu')).toBeTruthy();
    expect(screen.getByRole('button', { name: /openspec/i })).toBeDefined();
  });

  it('collapses openspec actions behind a disclosure toggle on mobile', async () => {
    const innerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      expect(screen.queryByRole('button', { name: 'implement_action' })).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'expand change-a' }));

      expect(screen.getByRole('button', { name: 'implement_action' })).toBeDefined();
      expect(screen.getByRole('button', { name: 'collapse change-a' })).toBeDefined();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
    }
  });

  it('keeps the OpenSpec Auto Deliver launcher outside the mobile change-list scroller', async () => {
    const innerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
          { name: 'change-b', path: '/repo/openspec/changes/change-b', isDir: true, hidden: false },
          { name: 'change-c', path: '/repo/openspec/changes/change-c', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      fireEvent.click(screen.getByRole('button', { name: 'expand change-a' }));
      fireEvent.click(screen.getByRole('button', { name: 'Auto' }));

      const launcher = screen.getByTestId('openspec-auto-launcher');
      const mobileSheet = document.querySelector('.menu-dropdown-openspec-inline') as HTMLElement;
      const scrollArea = document.querySelector('.openspec-dropdown-scroll') as HTMLElement;
      expect(launcher).toBeDefined();
      expect(mobileSheet).toBeTruthy();
      expect(scrollArea).toBeTruthy();
      expect(scrollArea.contains(launcher)).toBe(false);
      expect(launcher.parentElement).toBe(mobileSheet);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
    }
  });

  it('anchors the openspec audit submenu to the audit button on mobile', async () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect() {
      const el = this as HTMLElement;
      if (el.classList?.contains('shortcuts-model')) {
        return {
          x: 250, y: 0, top: 720, left: 250, right: 360, bottom: 752, width: 110, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      if (el.textContent?.trim() === 'audit_action') {
        return {
          x: 260, y: 0, top: 648, left: 260, right: 328, bottom: 676, width: 68, height: 28,
          toJSON() { return {}; },
        } as DOMRect;
      }
      return {
        x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
        toJSON() { return {}; },
      } as DOMRect;
    });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      fireEvent.click(screen.getByRole('button', { name: 'expand change-a' }));
      fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));

      const submenu = document.querySelector('.openspec-submenu') as HTMLElement;
      expect(submenu).toBeTruthy();
      expect(submenu.className).toContain('openspec-submenu-inline');
      expect(within(submenu).getByRole('button', { name: 'audit_implementation_action' })).toBeDefined();
      expect(within(submenu).getByRole('button', { name: 'audit_spec_action' })).toBeDefined();
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('renders the openspec change list inline in compact mobile mode', async () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect() {
      const el = this as HTMLElement;
      if (el.classList?.contains('shortcuts-model')) {
        return {
          x: 300, y: 0, top: 708, left: 300, right: 372, bottom: 740, width: 72, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      if (el.getAttribute('title') === 'OpenSpec changes') {
        return {
          x: 314, y: 0, top: 708, left: 314, right: 372, bottom: 740, width: 58, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      return {
        x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
        toJSON() { return {}; },
      } as DOMRect;
    });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
          compact={true}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      const dropdown = document.querySelector('.menu-dropdown-openspec') as HTMLElement;
      expect(dropdown).toBeTruthy();
      expect(dropdown.className).toContain('menu-dropdown-openspec-inline');
      expect(dropdown.style.position).toBe('');
      expect(within(dropdown).getByRole('button', { name: 'change-a' })).toBeDefined();
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('renders the openspec change list inline on mobile for the main session', async () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'main-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      const dropdown = document.querySelector('.menu-dropdown-openspec') as HTMLElement;
      expect(dropdown).toBeTruthy();
      expect(dropdown.className).toContain('menu-dropdown-openspec-inline');
      expect(within(dropdown).getByRole('button', { name: 'change-a' })).toBeDefined();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('anchors the openspec propose submenu to the propose button on mobile', async () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect() {
      const el = this as HTMLElement;
      if (el.classList?.contains('shortcuts-model')) {
        return {
          x: 250, y: 0, top: 720, left: 250, right: 360, bottom: 752, width: 110, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      if (el.textContent?.trim() === 'propose_action') {
        return {
          x: 265, y: 0, top: 662, left: 265, right: 375, bottom: 694, width: 110, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      return {
        x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
        toJSON() { return {}; },
      } as DOMRect;
    });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [],
      });
      await flushAsync();

      fireEvent.click(screen.getByRole('button', { name: 'propose_action' }));

      const submenu = document.querySelector('.openspec-submenu') as HTMLElement;
      expect(submenu).toBeTruthy();
      expect(submenu.className).toContain('openspec-submenu-inline');
      expect(within(submenu).getByRole('button', { name: 'propose_from_discussion_action' })).toBeDefined();
      expect(within(submenu).getByRole('button', { name: 'propose_from_description_action' })).toBeDefined();
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('opens the openspec audit submenu below the trigger when the trigger is high in the viewport', async () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect() {
      const el = this as HTMLElement;
      if (el.classList?.contains('shortcuts-model')) {
        return {
          x: 250, y: 0, top: 720, left: 250, right: 360, bottom: 752, width: 110, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      if (el.textContent?.trim() === 'audit_action') {
        return {
          x: 248, y: 0, top: 92, left: 248, right: 328, bottom: 120, width: 80, height: 28,
          toJSON() { return {}; },
        } as DOMRect;
      }
      return {
        x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
        toJSON() { return {}; },
      } as DOMRect;
    });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      fireEvent.click(screen.getByRole('button', { name: 'expand change-a' }));
      fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));

      const submenu = document.querySelector('.openspec-submenu') as HTMLElement;
      expect(submenu).toBeTruthy();
      expect(submenu.className).toContain('openspec-submenu-inline');
      expect(within(submenu).getByRole('button', { name: 'audit_implementation_action' })).toBeDefined();
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });


});
