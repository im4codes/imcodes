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

describe('SessionControls (queue & send)', () => {
  afterEach(() => { resetReconnectOutboxForTests(); setupSessionControlsAfterEach(__resetPrefCacheForTests); });
  beforeEach(() => { resetReconnectOutboxForTests(); setupSessionControlsBeforeEach(); });

  it('clears input after send', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'hello world';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    expect(input.textContent).toBe('');
  });

  it('ignores legacy pendingMessages when pending entries are empty', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          runtimeType: 'transport',
          transportPendingMessages: ['queued first', 'queued second'],
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
    expect(screen.queryByText('queued first')).toBeNull();
    expect(screen.queryByText('queued second')).toBeNull();
  });

  it('does not resurrect stale pendingMessages when a versioned empty entries snapshot is present', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          runtimeType: 'transport',
          transportPendingMessages: ['stale queued'],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 12,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
    expect(screen.queryByText('stale queued')).toBeNull();
  });

  it('does not create or clear a queued card from legacy pendingMessages', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['legacy stale send'],
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByText('legacy stale send')).toBeNull();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'transport-user:real-command-id',
          sessionId: 'qwen-session',
          type: 'user.message',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'legacy stale send', commandId: 'real-command-id' },
        },
      });
    });

    expect(screen.queryByText('legacy stale send')).toBeNull();
  });

  it('clears the queued card when a drained user.message carries commandId != clientMessageId (recovery drain)', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['commit&push'],
          transportPendingMessageEntries: [{ clientMessageId: 'cmid-1', text: 'commit&push' }],
          transportPendingMessageVersion: 1,
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('commit&push')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'transport-user:cmid-1',
          sessionId: 'qwen-session',
          type: 'user.message',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          // Recovery/resend drain shape: BOTH ids, commandId != clientMessageId.
          // Settling only commandId (the regression) left the card up.
          payload: { text: 'commit&push', commandId: 'daemon-cmd-xyz', clientMessageId: 'cmid-1', pendingMessageVersion: 2 },
        },
      });
    });

    expect(screen.queryByText('commit&push')).toBeNull();
  });

  it('suppresses a stale editable queue card from the materialized timeline after a live queue frame is missed', () => {
    const ws = makeWs();
    const activeSession = makeSession({
      name: 'qwen-session',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessageEntries: [{ clientMessageId: 'queued-before-drain', text: 'old queued text' }],
      transportPendingMessageVersion: 8,
    });
    const { rerender } = render(
      <SessionControls
        ws={ws as any}
        activeSession={activeSession}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('old queued text')).toBeDefined();

    // The sub-session timeline has already materialized the daemon's delivery,
    // but the parent SessionInfo is intentionally stale and no live WS event is
    // emitted to SessionControls. This is the production failure that left an
    // editable card whose edit later failed with "Queued message not found".
    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={activeSession}
        quickData={makeQuickData() as any}
        transportTimelineEvents={[{
          eventId: 'transport-user:queued-before-drain',
          sessionId: 'qwen-session',
          type: 'user.message',
          ts: Date.now(),
          seq: 2,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            text: 'old queued text',
            clientMessageId: 'queued-before-drain',
            pendingMessageVersion: 9,
          },
        }]}
      />,
    );

    expect(screen.queryByText('old queued text')).toBeNull();
    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
  });

  it('treats partial queued transport entries as authoritative', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['queued first', 'queued second'],
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'queued first' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('queued first')).toBeDefined();
    expect(screen.queryByText('queued second')).toBeNull();
  });

  it('renders shared actor labels on queued transport messages', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['shared queued'],
          transportPendingMessageEntries: [
            {
              clientMessageId: 'msg-shared',
              text: 'shared queued',
              sharedActor: {
                actorUserId: 'user-shared',
                actorDisplayName: 'Ada Shared',
                effectiveActorRole: 'participant',
                origin: 'shared-tab',
                actionId: 'action-shared',
                primaryShareId: 'share-1',
                authorizedAt: 1,
                snapshot: {
                  target: { kind: 'main', serverId: 'srv-1', sessionName: 'qwen-session' },
                  effectiveRole: 'participant',
                  historyCutoffAt: 1,
                  authorizedAt: 1,
                  primaryShareId: 'share-1',
                  coveringShareIds: ['share-1'],
                  expiresAt: null,
                  nextCoverageRecheckAt: null,
                },
              },
            },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('shared queued')).toBeDefined();
    expect(screen.getByText('Ada Shared · Participant')).toBeDefined();
  });

  it('renders server-member actor labels on queued transport messages', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['member queued'],
          transportPendingMessageEntries: [
            {
              clientMessageId: 'msg-member',
              text: 'member queued',
              sharedActor: {
                actorUserId: 'user-member',
                actorDisplayName: 'Mira Member',
                effectiveActorRole: 'server-member',
                origin: 'server-member',
                actionId: 'action-member',
                primaryShareId: null,
                authorizedAt: 1,
                snapshot: {
                  target: { kind: 'main', serverId: 'srv-1', sessionName: 'qwen-session' },
                  effectiveRole: 'participant',
                  historyCutoffAt: 0,
                  authorizedAt: 1,
                  primaryShareId: null,
                  coveringShareIds: [],
                  nextCoverageRecheckAt: null,
                },
              },
            },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('member queued')).toBeDefined();
    expect(screen.getByText('Mira Member · Server member')).toBeDefined();
  });

  it('does not offer edit or delete actions for legacy queued fallback entries', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['queued first'],
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByRole('button', { name: /edit/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /delete/i })).toBeNull();
  });

  it('stop action requires 3-level inline confirmation for main session without window.confirm', () => {
    const ws = makeWs();
    const confirmSpy = vi.spyOn(window, 'confirm');
    const onErrorToast = vi.fn();
    try {
      render(<SessionControls ws={ws as any} onErrorToast={onErrorToast} activeSession={makeSession({ name: 'my-session', project: 'my-project' })} quickData={makeQuickData() as any} />);
      // Open the ⋯ menu
      fireEvent.click(screen.getByTitle('actions'));
      const actionsMenu = document.querySelector('.session-actions-menu') as HTMLElement;
      // Click 1: triggers level 1 (warn)
      const stopBtn = within(actionsMenu).getByRole('button', { name: /stop/i });
      fireEvent.click(stopBtn);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      // Click 2: triggers level 2 (danger)
      const warnBtn = within(actionsMenu).getByRole('button', { name: /stop/i });
      fireEvent.click(warnBtn);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      // Click 3: executes stop directly without blocking window.confirm
      const dangerBtn = within(actionsMenu).getByRole('button', { name: /stop/i });
      fireEvent.click(dangerBtn);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('stop', { project: 'my-project' });
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(onErrorToast).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('restart action executes on 2nd inline confirmation click without window.confirm', () => {
    const ws = makeWs();
    const confirmSpy = vi.spyOn(window, 'confirm');
    try {
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session', project: 'my-project' })} quickData={makeQuickData() as any} />);
      fireEvent.click(screen.getByTitle('actions'));
      const actionsMenu = document.querySelector('.session-actions-menu') as HTMLElement;
      const restartBtn = within(actionsMenu).getByRole('button', { name: /restart/i });
      fireEvent.click(restartBtn);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      fireEvent.click(within(actionsMenu).getByRole('button', { name: /confirm_restart/i }));
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('restart', { project: 'my-project' });
      expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('input changes on typing', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'typed text';
    fireEvent.input(input);
    expect(input.textContent).toBe('typed text');
  });

  it('send button is disabled when ws is null', () => {
    render(<SessionControls ws={null} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const sendBtn = screen.getByRole('button', { name: /send/i }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
  });

  it('input has contenteditable false when activeSession is null', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={null} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.getAttribute('contenteditable')).toBe('false');
  });

  it('pressing Enter submits the message', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'enter message';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'enter message',
    });
  });

  it('typing /stop in a transport input sends direct urgent cancel instead of chat text', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({ name: 'qwen-session', agentType: 'qwen', state: 'running' })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '/stop';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    // STOP must stay on the urgent lane. A regular session.cancel would be
    // gated by ws-client probe state and can be dropped during tab/focus
    // resume, which is the regression this test locks down.
    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
    expect(gatherSendCalls(ws)).not.toContainEqual(expect.objectContaining({ text: '/stop' }));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('puts a running Append-mode send straight into the timeline instead of the queue strip', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    // Append is the account default -- no toggle needed.
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'steer the running turn';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    const payload = gatherSendCalls(ws)[0];
    expect(payload).toMatchObject({
      sessionName: 'qwen-session',
      text: 'steer the running turn',
      deliveryMode: SESSION_SEND_DELIVERY_MODES.APPEND,
    });
    // Optimistic timeline bubble, keyed by the same id the daemon echoes.
    expect(onSend).toHaveBeenCalledOnce();
    expect(onSend.mock.calls[0]![1]).toBe('steer the running turn');
    expect(onSend.mock.calls[0]![2]).toMatchObject({
      commandId: payload.commandId,
      extra: { deliveryMode: SESSION_SEND_DELIVERY_MODES.APPEND },
    });
    // ...and no local queue card for it.
    expect(screen.queryByText('steer the running turn')).toBeNull();
  });

  it('shows a running transport send in the queue instead of injecting a timeline bubble', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'queue this while busy';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: 'queue this while busy',
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText('queue this while busy')).toBeDefined();
  });

  it('uses active thinking as a busy signal for transport sends even before session.state catches up', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        activeThinking={true}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'queue from thinking';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: 'queue from thinking',
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText('queue from thinking')).toBeDefined();
  });

  it('uses active timeline turn as a busy signal for transport sends after assistant text starts', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        activeTransportTurn={true}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'queue after assistant text';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: 'queue after assistant text',
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText('queue after assistant text')).toBeDefined();
  });

  it('keeps a normal send pending (no red localFailure) when the socket throws WebSocket not connected', () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('WebSocket not connected');
    });
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'must not vanish';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(onSend).toHaveBeenCalledWith('qwen-session', 'must not vanish', expect.objectContaining({
      commandId: expect.any(String),
    }));
    const sentMeta = onSend.mock.calls[0]?.[2] as { localFailure?: string } | undefined;
    expect(sentMeta?.localFailure).toBeUndefined();
  });

  it('falls back to HTTP send when the socket write throws and serverId is available', () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('WebSocket not connected');
    });
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
        serverId="server-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'fallback send';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(sendSessionViaHttpMock).toHaveBeenCalledWith('server-1', expect.objectContaining({
      sessionName: 'qwen-session',
      text: 'fallback send',
      commandId: expect.any(String),
    }));
    expect(onSend).toHaveBeenCalledWith('qwen-session', 'fallback send', expect.not.objectContaining({
      localFailure: expect.any(String),
    }));
  });

  it('falls back to HTTP send when ws is temporarily unavailable', () => {
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={null}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
        serverId="server-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'http only send';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(sendSessionViaHttpMock).toHaveBeenCalledWith('server-1', expect.objectContaining({
      sessionName: 'qwen-session',
      text: 'http only send',
      commandId: expect.any(String),
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(onSend).toHaveBeenCalledWith('qwen-session', 'http only send', expect.objectContaining({
      commandId: expect.any(String),
    }));
  });

  it('forwards explicit companion or primary-override accountUserId on HTTP send and cancel fallback only when defined', () => {
    for (const accountUserId of [undefined, 'usr-comp', null] as const) {
      sendSessionViaHttpMock.mockClear();
      cancelSessionViaHttpMock.mockClear();
      const ws = {
        ...makeWs(),
        getExplicitAccountUserId: () => accountUserId,
      };
      ws.sendSessionCommandUrgent.mockImplementation(() => {
        throw new Error('WebSocket not connected');
      });
      const { unmount } = render(
        <SessionControls
          ws={ws as any}
          activeSession={makeTransportSession({
            name: 'qwen-session',
            agentType: 'qwen',
            state: 'running',
          })}
          quickData={makeQuickData() as any}
          onSend={vi.fn()}
          serverId="server-1"
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = `scoped ${String(accountUserId)}`;
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

      if (accountUserId === undefined) {
        expect(sendSessionViaHttpMock.mock.calls[0]).toHaveLength(2);
        expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
          'server-1',
          expect.objectContaining({ sessionName: 'qwen-session', text: 'scoped undefined' }),
        );
      } else {
        expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
          'server-1',
          expect.objectContaining({ sessionName: 'qwen-session', text: `scoped ${String(accountUserId)}` }),
          { accountUserId },
        );
      }

      const stopBtn = screen.getByRole('button', { name: /^stop$/i }) as HTMLButtonElement;
      fireEvent.click(stopBtn);
      if (accountUserId === undefined) {
        expect(cancelSessionViaHttpMock.mock.calls[0]).toHaveLength(2);
        expect(cancelSessionViaHttpMock).toHaveBeenCalledWith(
          'server-1',
          expect.objectContaining({ sessionName: 'qwen-session' }),
        );
      } else {
        expect(cancelSessionViaHttpMock).toHaveBeenCalledWith(
          'server-1',
          expect.objectContaining({ sessionName: 'qwen-session' }),
          { accountUserId },
        );
      }
      unmount();
    }
  });

  it('keeps a running transport send pending (no red failed badge) when the socket throws WebSocket not connected', () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('WebSocket not connected');
    });
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'queued while reconnecting';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText('queued while reconnecting')).toBeDefined();
    expect(screen.getByLabelText('sendingLabel')).toBeDefined();
    expect(screen.queryByLabelText('sendFailedLabel')).toBeNull();
  });

  it('preserves offline transport queued send across reconnect empty snapshot and auto-replays with original commandId', async () => {
    const ws = makeWs();
    let wsConnected = false;
    ws.sendSessionCommandUrgent.mockImplementation(() => {
      if (!wsConnected) throw new Error('WebSocket not connected');
    });
    const view = render(
      <SessionControls
        ws={ws as any}
        connected={false}
        serverId="srv-reconn-q"
        activeSession={makeTransportSession({
          name: 'qwen-reconn',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageVersion: 1,
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'offline busy send';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    // Survives authoritative empty queue snapshot upon reconnect!
    wsConnected = true;
    view.rerender(
      <SessionControls
        ws={ws as any}
        connected={true}
        serverId="srv-reconn-q"
        activeSession={makeTransportSession({
          name: 'qwen-reconn',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageVersion: 2,
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('offline busy send')).toBeDefined();
    expect(screen.queryByLabelText('sendFailedLabel')).toBeNull();

    // Emitting session.event connected replays the exact original commandId via WS.
    ws.sendSessionCommandUrgent.mockClear();
    act(() => {
      ws.emit({ type: 'session.event', event: 'connected' });
    });
    await waitFor(() => {
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
        sessionName: 'qwen-reconn',
        text: 'offline busy send',
        commandId: expect.any(String),
      }));
    });
  });

  it('keeps an optimistic queue entry across transient non-running session snapshots', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'do not disappear';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('do not disappear')).toBeDefined();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    expect(screen.getByText('do not disappear')).toBeDefined();
  });

  it('does not clear a new local queue entry when an older daemon queue drains', () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: ['old daemon queued'],
          transportPendingMessageEntries: [{ clientMessageId: 'old-daemon-id', text: 'old daemon queued' }],
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('old daemon queued')).toBeDefined();

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'new local send must stay';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('new local send must stay')).toBeDefined();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByText('old daemon queued')).toBeNull();
    expect(screen.getByText('new local send must stay')).toBeDefined();
  });

  it('clears optimistic queue entries when daemon sends an authoritative empty pending snapshot', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'queued then drained';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('queued then drained')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'state-empty-pending',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 1,
            pendingMessageEntries: [],
          },
        },
      });
    });

    expect(screen.queryByText('queued then drained')).toBeNull();
  });

  it('drops an incoming queued entry once its message reaches the timeline even if the snapshot still lists it', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          // Daemon snapshot still lists the message as pending — the stale
          // snapshot the resend / auto-deliver "queued" emit leaves until idle.
          transportPendingMessages: ['stuck message'],
          transportPendingMessageEntries: [{ clientMessageId: 'stuck-1', text: 'stuck message' }],
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('stuck message')).toBeDefined();

    // The message reaches the timeline → delivered, no longer queued.
    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'um-stuck-1',
          sessionId: 'qwen-session',
          type: 'user.message',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'stuck message', commandId: 'stuck-1' },
        },
      });
    });

    // The daemon pending snapshot (prop) STILL lists it, but the timeline is
    // authoritative — the zombie queued entry is gone.
    expect(screen.queryByText('stuck message')).toBeNull();
  });

  it('applies a realtime empty queue snapshot even when activeSession props still carry stale queued entries', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: ['stale prop queued'],
          transportPendingMessageEntries: [{ clientMessageId: 'stale-prop-1', text: 'stale prop queued' }],
          transportPendingMessageVersion: 3,
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('stale prop queued')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'state-empty-pending-live',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 2,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 4,
            pendingMessageEntries: [],
          },
        },
      });
    });

    expect(screen.queryByText('stale prop queued')).toBeNull();
  });

  it('applies realtime empty queue snapshots for sub-session controls too', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          project: 'my-project',
          role: 'w1',
          agentType: 'codex-sdk',
          state: 'running',
          transportPendingMessages: ['sub stale queued'],
          transportPendingMessageEntries: [{ clientMessageId: 'sub-stale-1', text: 'sub stale queued' }],
          transportPendingMessageVersion: 5,
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('sub stale queued')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'sub-state-empty-pending-live',
          sessionId: 'deck_sub_worker',
          type: 'session.state',
          ts: Date.now(),
          seq: 3,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 6,
            pendingMessageEntries: [],
          },
        },
      });
    });

    expect(screen.queryByText('sub stale queued')).toBeNull();
  });

  it('keeps the sub-session queue listener mounted across parent session-state rerenders', () => {
    const ws = makeWs();
    const queuedEntry = { clientMessageId: 'sub-burst-1', text: 'sub burst queued' };
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_burst',
          project: 'my-project',
          role: 'w1',
          agentType: 'codex-sdk',
          state: 'stopping',
          transportPendingMessageEntries: [queuedEntry],
          transportPendingMessageVersion: 7,
        })}
        subSessionId="burst"
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('sub burst queued')).toBeDefined();
    const queueListenerRegistrationCount = () => ws.onMessage.mock.calls.filter(
      ([handler]) => (handler as { name?: string }).name === 'handleRealtimeQueueMessage',
    ).length;
    expect(queueListenerRegistrationCount()).toBe(1);

    // The parent queue/session projection handles the first state event before
    // SessionControls and supplies a new SessionInfo object. This used to
    // unsubscribe/re-subscribe the queue listener, creating a gap in which the
    // next frames in the same daemon burst could be missed.
    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_burst',
          project: 'my-project',
          role: 'w1',
          agentType: 'codex-sdk',
          state: 'idle',
          transportPendingMessageEntries: [queuedEntry],
          transportPendingMessageVersion: 7,
        })}
        subSessionId="burst"
        quickData={makeQuickData() as any}
      />,
    );
    expect(queueListenerRegistrationCount()).toBe(1);

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'sub-burst-empty-v8',
          sessionId: 'deck_sub_burst',
          type: 'session.state',
          ts: Date.now(),
          seq: 822,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'idle',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 8,
            pendingMessageEntries: [],
          },
        },
      });
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'sub-burst-user-message',
          sessionId: 'deck_sub_burst',
          type: 'user.message',
          ts: Date.now() + 1,
          seq: 827,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            text: 'sub burst queued',
            commandId: 'sub-burst-1',
            clientMessageId: 'sub-burst-1',
          },
        },
      });
    });

    expect(screen.queryByText('sub burst queued')).toBeNull();
    expect(queueListenerRegistrationCount()).toBe(1);
  });

  it('applies session_list empty queue snapshots without waiting for parent props to refresh', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [{ clientMessageId: 'stale-list-1', text: 'stale list queued' }],
          transportPendingMessageVersion: 7,
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('stale list queued')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'qwen-session',
          project: 'my-project',
          role: 'brain',
          agentType: 'qwen',
          state: 'running',
          runtimeType: 'transport',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 8,
          transportPendingMessageVersion: 8,
          pendingMessageEntries: [],
          transportPendingMessageEntries: [],
        }],
      });
    });

    expect(screen.queryByText('stale list queued')).toBeNull();
  });

  it('applies subsession.sync empty queue snapshots without waiting for a window refresh', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          project: 'my-project',
          role: 'w1',
          state: 'running',
          transportPendingMessageEntries: [{ clientMessageId: 'stale-sub-sync-1', text: 'stale sub sync queued' }],
          transportPendingMessageVersion: 9,
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('stale sub sync queued')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'subsession.sync',
        id: 'worker',
        sessionName: 'deck_sub_worker',
        state: 'running',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 10,
        transportPendingMessageVersion: 10,
        pendingMessageEntries: [],
        transportPendingMessageEntries: [],
      });
    });

    expect(screen.queryByText('stale sub sync queued')).toBeNull();
  });

  it('clears a local queued entry when reconnect snapshot advances to an empty queue', () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 0,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'sent while browser was offline';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('sent while browser was offline')).toBeDefined();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 2,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByText('sent while browser was offline')).toBeNull();
  });

  it('keeps a new local queue entry when the empty daemon baseline has not advanced', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 7,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'new send after empty baseline';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(screen.getByText('new send after empty baseline')).toBeDefined();
  });

  it('clears a local queued entry when an empty daemon baseline advances after the send', async () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 7,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'fast drained local send';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('fast drained local send')).toBeDefined();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 8,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    await waitFor(() => expect(screen.queryByText('fast drained local send')).toBeNull());
  });

  it('does not clear an optimistic queue entry by text when the authoritative user.message lacks ids', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'queued text fallback';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('queued text fallback')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'user-message-no-id',
          sessionId: 'qwen-session',
          type: 'user.message',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'queued   text fallback' },
        },
      });
    });

    expect(screen.getByText('queued text fallback')).toBeDefined();
  });

  it('keeps a local queued send pending (no red badge) on retryable daemon_offline and marks failed on terminal command.failed', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'failed but visible';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    const sent = gatherSendCalls(ws)[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'command.failed',
        session: 'qwen-session',
        commandId: sent.commandId,
        reason: 'daemon_offline',
        retryable: true,
      });
    });

    expect(screen.getByText('failed but visible')).toBeDefined();
    expect(screen.getByLabelText('sendingLabel')).toBeDefined();
    expect(screen.queryByLabelText('sendFailedLabel')).toBeNull();

    // Terminal semantic rejection still flips to failed cleanly.
    act(() => {
      ws.emit({
        type: 'command.failed',
        session: 'qwen-session',
        commandId: sent.commandId,
        reason: 'session_not_found',
        retryable: false,
      });
    });
    expect(screen.getByLabelText('sendFailedLabel')).toBeDefined();
    expect(screen.getByRole('button', { name: 'retrySend' })).toBeDefined();
  });

  it('lets an authoritative daemon queue snapshot replace optimistic queue entries', () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'local only';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    const sent = gatherSendCalls(ws)[0] as { commandId: string };
    expect(screen.getByText('local only')).toBeDefined();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: ['daemon queued'],
          transportPendingMessageEntries: [{ clientMessageId: sent.commandId, text: 'daemon queued' }],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('daemon queued')).toBeDefined();
    expect(screen.queryByText('local only')).toBeNull();
  });

  it('does not queue transport slash commands while running', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '/clear';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: '/clear',
    });
    expect(onSend).toHaveBeenCalledWith('qwen-session', '/clear', expect.objectContaining({
      commandId: expect.any(String),
    }));
    expect(screen.queryByRole('button', { name: '1 queued' })).toBeNull();
  });

  it('sends /compact without creating an optimistic user bubble', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '/compact';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: '/compact',
    });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('qwen oauth model dropdown only shows coder-model even if stale model list exists', () => {
    render(<SessionControls
      ws={makeWs() as any}
      activeSession={makeSession({
        agentType: 'qwen',
        qwenAuthType: 'qwen-oauth',
        qwenModel: 'coder-model',
        qwenAvailableModels: ['coder-model', 'qwen3-coder-plus', 'qwen3-max-2026-01-23'],
      })}
      quickData={makeQuickData() as any}
    />);
    fireEvent.click(screen.getByRole('button', { name: /qwen_tier_free/i }));
    expect(screen.getByText(/coder-model/)).toBeDefined();
    expect(screen.queryByText(/qwen3-coder-plus/)).toBeNull();
    expect(screen.queryByText(/qwen3-max-2026-01-23/)).toBeNull();
  });

  it('discovers and switches models within an active CC SDK preset session', async () => {
    localStorage.setItem('imcodes-model', 'opus[1M]');
    const ws = makeWs();

    render(<SessionControls
      ws={ws as any}
      activeSession={makeSession({
        name: 'deck_sub_minimax',
        agentType: 'claude-code-sdk',
        runtimeType: 'transport',
        ccPreset: 'minimax',
        requestedModel: 'MiniMax-M3',
        activeModel: 'MiniMax-M3',
        modelDisplay: 'MiniMax-M3',
      })}
      quickData={makeQuickData() as any}
    />);

    const request = await waitFor(() => {
      const found = ws.send.mock.calls
        .map((call) => call[0])
        .find((message) => (
          message?.type === 'transport.list_models'
          && message?.agentType === 'claude-code-sdk'
          && message?.ccPreset === 'minimax'
        ));
      expect(found).toBeDefined();
      return found;
    });
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'claude-code-sdk',
      ccPreset: 'minimax',
      requestId: request.requestId,
      models: [{ id: 'MiniMax-M3' }, { id: 'MiniMax-M2.7' }],
      defaultModel: 'MiniMax-M3',
    }));
    fireEvent.click(screen.getByRole('button', { name: /^MiniMax-M3$/i }));
    expect(screen.getByRole('button', { name: /^● MiniMax-M3$/i })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /^○ MiniMax-M2.7$/i }));
    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_sub_minimax',
      text: '/model MiniMax-M2.7',
    }));
    expect(screen.queryByRole('button', { name: /opus/i })).toBeNull();
  });

  it('uses the claude-code-sdk active model when sub-session preset metadata is absent', () => {
    localStorage.setItem('imcodes-model', 'opus[1M]');

    render(<SessionControls
      ws={makeWs() as any}
      activeSession={makeSession({
        name: 'deck_sub_minimax',
        agentType: 'claude-code-sdk',
        runtimeType: 'transport',
        requestedModel: 'MiniMax-M3',
        activeModel: 'MiniMax-M3',
        modelDisplay: 'MiniMax-M3',
      })}
      quickData={makeQuickData() as any}
    />);

    fireEvent.click(screen.getByRole('button', { name: /^MiniMax-M3$/i }));
    expect(screen.getByRole('button', { name: /^● MiniMax-M3$/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /opus/i })).toBeNull();
  });

  it('shows level control for qwen and sends /thinking', () => {
    const ws = makeWs();
    render(<SessionControls
      ws={ws as any}
      activeSession={makeSession({
        name: 'qwen-session',
        agentType: 'qwen',
        runtimeType: 'transport',
        effort: 'medium',
      })}
      quickData={makeQuickData() as any}
    />);

    fireEvent.click(screen.getByRole('button', { name: /^medium$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^○ high$/i }));
    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: '/thinking high',
    });
  });

  it('forces qwen compatible API sessions to high thinking mode', () => {
    render(<SessionControls
      ws={makeWs() as any}
      activeSession={makeSession({
        name: 'qwen-compatible-session',
        agentType: 'qwen',
        runtimeType: 'transport',
        effort: 'high',
        ccPreset: 'MiniMax',
        qwenAuthType: 'api-key',
      })}
      quickData={makeQuickData() as any}
    />);

    expect(screen.getByRole('button', { name: /^high$/i })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /^high$/i }));
    expect(screen.queryByRole('button', { name: /^○ off$/i })).toBeNull();
  });


  it('shows queued transport messages at the bottom', () => {
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessages: ['queued send', 'second queued send'],
      transportPendingMessageEntries: [
        { clientMessageId: 'msg-1', text: 'queued send' },
        { clientMessageId: 'msg-2', text: 'second queued send' },
      ],
    });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('transport_send_queued')).toBeDefined();
    expect(screen.getByText('queued send')).toBeDefined();
    expect(screen.getByText('second queued send')).toBeDefined();
  });

  it('can hide queued transport messages into a compact count pill', () => {
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessages: ['queued send', 'second queued send'],
      transportPendingMessageEntries: [
        { clientMessageId: 'msg-1', text: 'queued send' },
        { clientMessageId: 'msg-2', text: 'second queued send' },
      ],
    });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('queued send')).toBeDefined();
    expect(screen.getByText('second queued send')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'hide' }));

    expect(screen.getByRole('button', { name: '2 queued' })).toBeDefined();
    expect(screen.queryByText('queued send')).toBeNull();
    expect(screen.queryByText('second queued send')).toBeNull();
    expect(screen.queryByText('2 queued · showing latest only')).toBeNull();
  });

  it('appends one queued message into the active turn without cancelling it', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'append this' },
            { clientMessageId: 'msg-2', text: 'leave this queued' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const append = screen.getAllByRole('button', { name: 'transport_queue_append' })[0];
    expect(append.parentElement?.firstElementChild).toBe(append);
    fireEvent.click(append);

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
      sessionName: 'qwen-session',
      clientMessageIds: ['msg-1'],
      commandId: expect.any(String),
    }));
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'session.cancel' }));
    expect(screen.queryByText('append this')).toBeNull();
    expect(screen.getByText('leave this queued')).toBeDefined();
  });

  it('puts Append all at the far left and appends every queued message', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'first append' },
            { clientMessageId: 'msg-2', text: 'second append' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const appendAll = screen.getByRole('button', { name: 'transport_queue_append_all' });
    const hide = screen.getByRole('button', { name: 'hide' });
    expect(appendAll.parentElement).toBe(hide.parentElement);
    expect(appendAll.parentElement?.firstElementChild).toBe(appendAll);
    fireEvent.click(appendAll);

    expect(ws.send, 'the first click only arms the inline confirmation').not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session.append_queued_messages' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append_all_confirm' }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
      sessionName: 'qwen-session',
      clientMessageIds: ['msg-1', 'msg-2'],
      commandId: expect.any(String),
    }));
    expect(ws.send.mock.calls.filter(([payload]) => (
      (payload as { type?: string }).type === 'session.append_queued_messages'
    ))).toHaveLength(1);
    expect(screen.queryByText('first append')).toBeNull();
    expect(screen.queryByText('second append')).toBeNull();
  });

  it('cancels an armed Append all when its context changes', () => {
    const ws = makeWs();
    const controls = (sessionName: string, entries: SessionInfo['transportPendingMessageEntries'], subSessionId?: string) => (
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: sessionName,
          state: 'running',
          transportPendingMessageEntries: entries,
          transportPendingMessageVersion: entries?.length ?? 0,
        })}
        subSessionId={subSessionId}
        quickData={makeQuickData() as any}
      />
    );
    const view = render(controls('qwen-session', [
      { clientMessageId: 'msg-1', text: 'first append' },
      { clientMessageId: 'msg-2', text: 'second append' },
    ]));
    const arm = (): void => {
      fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append_all' }));
      expect(screen.getByRole('button', { name: 'transport_queue_append_all_confirm' })).toBeDefined();
    };
    const expectNotSent = (): void => {
      expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
        type: 'session.append_queued_messages',
      }));
    };

    arm();
    fireEvent.click(document.body);
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();

    arm();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();

    arm();
    view.rerender(controls('qwen-session', [
      { clientMessageId: 'msg-1', text: 'first append' },
      { clientMessageId: 'msg-2', text: 'second append' },
      { clientMessageId: 'msg-3', text: 'new queue content' },
    ]));
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();

    arm();
    view.rerender(controls('qwen-session', [
      { clientMessageId: 'msg-1', text: 'first append' },
      { clientMessageId: 'msg-2', text: 'second append' },
      { clientMessageId: 'msg-3', text: 'new queue content' },
    ], 'sub-2'));
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();

    arm();
    view.rerender(controls('other-session', [
      { clientMessageId: 'msg-1', text: 'first append' },
    ], 'sub-2'));
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();
    expectNotSent();
  });

  it('cancels an armed Append all when the server changes under it', () => {
    // serverId is part of the confirmation scope but was the one context change
    // the cancel test never varied. Confirming into a different server would
    // append this queue on a machine the user never looked at.
    const ws = makeWs();
    const controls = (serverId: string) => (
      <SessionControls
        ws={ws as any}
        serverId={serverId}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          state: 'running',
          transportPendingMessageEntries: [{ clientMessageId: 'msg-1', text: 'first append' }],
          transportPendingMessageVersion: 1,
        })}
        quickData={makeQuickData() as any}
      />
    );
    const view = render(controls('server-a'));

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append_all' }));
    expect(screen.getByRole('button', { name: 'transport_queue_append_all_confirm' })).toBeDefined();

    view.rerender(controls('server-b'));
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
    }));
  });

  it('does not claim Stop append admission from a websocket send alone', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({
      name: 'qwen-session', agentType: 'qwen', runtimeType: 'transport', state: 'running',
      transportPendingMessageEntries: [{ clientMessageId: 'stop-pending', text: '待发送消息' }],
    })} quickData={makeQuickData() as any} />);
    fireEvent.click(screen.getByRole('button', { name: /^stop$/i }));
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
  });

  it.each([
    ['accepted', 'stopped_and_dispatched', 'stop_queue_stopped'],
    ['accepted', undefined, 'stop_queue_unconfirmed'],
    ['error', undefined, 'stop_queue_unconfirmed'],
  ])('Stop uses matching actual outcome, retaining ids across old/rejected/out-of-order receipts (%s/%s)', async (status, outcome, label) => {
    const ws = makeWs();
    const session = makeSession({ name: 'qwen-session', agentType: 'qwen', runtimeType: 'transport', state: 'running',
      transportPendingMessageEntries: [{ clientMessageId: 'stop-receipt-B', text: 'retain original' }] });
    const view = render(<SessionControls ws={ws as any} activeSession={session} quickData={makeQuickData() as any} />);
    fireEvent.click(screen.getByRole('button', { name: /^stop$/i }));
    const request = gatherCancelCalls(ws)[0];
    expect(request.stopAndSendPendingMessageIds).toEqual(['stop-receipt-B']);
    view.rerender(<SessionControls ws={ws as any} activeSession={{ ...session, transportPendingMessageEntries: [
      ...session.transportPendingMessageEntries!, { clientMessageId: 'new-arrival', text: 'new during Stop' },
    ] }} quickData={makeQuickData() as any} />);
    fireEvent.click(screen.getByRole('button', { name: /^stop$/i }));
    expect(gatherCancelCalls(ws)).toHaveLength(1);
    await act(async () => ws.emit({ type: 'command.ack', session: 'other-target', commandId: request.commandId, status: 'accepted', stopQueueOutcome: 'appended' }));
    await act(async () => ws.emit({ type: 'command.ack', session: 'qwen-session', commandId: 'foreign-command', status: 'accepted', stopQueueOutcome: 'appended' }));
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
    await act(async () => ws.emit({ type: 'command.ack', session: 'qwen-session', commandId: request.commandId, status, stopQueueOutcome: outcome }));
    expect(screen.getByText(label)).toBeDefined();
    expect(screen.getByText('retain original')).toBeDefined();
    expect(screen.getByText('new during Stop')).toBeDefined();
    expect(gatherSendCalls(ws)).toEqual([]);
    await act(async () => ws.emit({ type: 'command.ack', session: 'qwen-session', commandId: request.commandId, status: 'accepted', stopQueueOutcome: 'appended' }));
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
  });

  it('a partial command rejection reconciles only its survivor without restoring accepted neighbours or claiming all appended', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeTransportSession({
      name: 'qwen-session', agentType: 'qwen', state: 'running',
      transportPendingMessageEntries: [
        { clientMessageId: 'mixed-before', text: 'accepted before' },
        { clientMessageId: 'mixed-command', text: 'command 原文' },
        { clientMessageId: 'mixed-after', text: 'accepted after' },
      ], transportPendingMessageVersion: 7,
      queueEpoch: 'queue-epoch-1', queueAuthorityId: 'queue-authority-1',
    })} quickData={makeQuickData() as any} />);
    confirmAppendAll();
    const request = ws.send.mock.calls.find(([frame]) => frame?.type === TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES)?.[0] as { commandId: string };
    await act(async () => ws.emit({
      type: 'command.ack', session: 'qwen-session', commandId: request.commandId, status: 'error',
      error: 'This provider cannot append to the active turn',
      queueEpoch: 'queue-epoch-1', queueAuthorityId: 'queue-authority-1', pendingMessageVersion: 10,
      queueReconcilesCommandId: request.commandId,
      pendingMessageEntries: [{ clientMessageId: 'mixed-command', text: 'command 原文', appendFallbackReason: 'unsupported' }],
      failedMessageEntries: [],
    }));
    await waitFor(() => expect(screen.queryByText('accepted before')).toBeNull());
    expect(screen.queryByText('accepted after')).toBeNull();
    expect(screen.getByText('command 原文')).toBeDefined();
    expect(screen.getAllByText('transport_append_fallback').length).toBeGreaterThan(0);
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
  });

  it.each([
    [{ deliveryMode: 'append' }, 'transport_append_pending'],
    [{ deliveryMode: 'append', appendFallbackReason: 'unsupported' }, 'transport_append_fallback'],
    [{ deliveryMode: 'queue' }, 'transport_send_queued'],
  ])('queue card distinguishes pending native admission from true idle fallback (%j)', (policy, label) => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({
      name: 'qwen-session', agentType: 'qwen', runtimeType: 'transport', state: 'running',
      transportPendingMessageEntries: [{ clientMessageId: 'policy-row', text: 'normal pending', ...policy }],
    })} quickData={makeQuickData() as any} />);
    expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
  });

  it('uses priority Stop selection and reports native append only after actual admission', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'append before stopping' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const stop = screen.getByRole('button', { name: /^stop$/i });
    expect(within(stop).getByText('1').classList.contains('shortcut-btn-stop-queue-count')).toBe(true);
    fireEvent.pointerDown(stop);
    fireEvent.click(stop, { detail: 1 });

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('cancel', expect.objectContaining({
      sessionName: 'qwen-session',
      stopAndSendPendingMessageIds: ['msg-1'],
      commandId: expect.any(String),
    }));
    expect(gatherCancelCalls(ws)).toHaveLength(1);
    expect(ws.sendSessionCommandUrgent.mock.calls.filter(([kind]) => kind === 'cancel')).toHaveLength(1);
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
    const request = gatherCancelCalls(ws)[0];
    await act(async () => ws.emit({ type: 'command.ack', session: 'qwen-session', commandId: request.commandId, status: 'accepted', stopQueueOutcome: 'appended' }));
    const notice = screen.getByText('Queued messages appended; the session is still running.').closest('[role="status"]')!;
    expect(notice.textContent).toContain('Queued messages appended; the session is still running.');
    expect(notice.classList.contains('queue-append-success-toast')).toBe(true);
  });

  it('does not duplicate the priority Stop selection after a delayed click', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({
            name: 'qwen-session',
            agentType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
            transportPendingMessageEntries: [
              { clientMessageId: 'msg-delayed-click', text: 'append despite delayed click' },
            ],
          })}
          quickData={makeQuickData() as any}
        />,
      );

      const stop = screen.getByRole('button', { name: /^stop$/i });
      fireEvent.pointerDown(stop);
      expect(screen.getByText('append despite delayed click')).toBeDefined();

      // Simulate streaming/main-thread jank beyond the old 600 ms guard.
      now.mockReturnValue(1_701);
      fireEvent.click(stop, { detail: 1 });

      expect(ws.sendSessionCommandUrgent.mock.calls.filter(([kind]) => kind === 'cancel')).toHaveLength(1);
      expect(gatherCancelCalls(ws)).toHaveLength(1);
    } finally {
      now.mockRestore();
    }
  });

  it('offers immediate append for a locally queued message before daemon synchronization', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'append before daemon echo';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    const send = gatherSendCalls(ws).at(-1);
    expect(send?.commandId).toEqual(expect.any(String));

    const append = screen.getByRole('button', { name: 'transport_queue_append' });
    fireEvent.click(append);

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
      sessionName: 'qwen-session',
      clientMessageIds: [send?.commandId],
    }));
    expect(gatherCancelCalls(ws)).toEqual([]);
  });

  it('projects a manually appended queue row into the timeline immediately and removes it on rejection', async () => {
    const ws = makeWs();
    const onSend = vi.fn();
    const onRemoveOptimisticMessage = vi.fn();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'manual-append-1', text: 'show me immediately' },
          ],
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
        onRemoveOptimisticMessage={onRemoveOptimisticMessage}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    // This callback owns the timeline projection and runs in the click turn,
    // before any daemon/provider response can arrive.
    expect(onSend).toHaveBeenCalledWith('qwen-session', 'show me immediately', {
      commandId: 'manual-append-1',
      queueAppend: true,
    });
    expect(onRemoveOptimisticMessage).not.toHaveBeenCalled();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          state: 'running',
          // Simulate the lagging parent/session snapshot in the screenshot.
          transportPendingMessageEntries: [
            { clientMessageId: 'manual-append-1', text: 'show me immediately' },
          ],
          transportPendingMessageVersion: 1,
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
        onRemoveOptimisticMessage={onRemoveOptimisticMessage}
      />,
    );
    expect(screen.queryByText('show me immediately')).toBeNull();

    await act(async () => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'provider rejected append',
      });
    });

    expect(onRemoveOptimisticMessage).toHaveBeenCalledWith('manual-append-1');
    expect(screen.getByText('show me immediately')).toBeDefined();
  });

  it('keeps Stop in append mode while a local queue row is still synchronizing', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'stop must append immediately';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    const send = gatherSendCalls(ws).at(-1);

    const stop = screen.getByRole('button', { name: /^stop$/i });
    expect(within(stop).getByText('1')).toBeDefined();
    fireEvent.pointerDown(stop);
    fireEvent.click(stop);

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('cancel', expect.objectContaining({
      sessionName: 'qwen-session',
      stopAndSendPendingMessageIds: [send?.commandId],
    }));
    expect(gatherCancelCalls(ws)).toHaveLength(1);
  });

  it('keeps a failed local queue row out of Append and lets Stop remain a real cancel', () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementationOnce(() => {
      throw new Error('API 403: forbidden');
    });
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'failed rows must not append';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(screen.getByRole('button', { name: 'retrySend' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'transport_queue_append' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'transport_queue_append_all' })).toBeNull();
    const stop = screen.getByRole('button', { name: /^stop$/i });
    expect(stop.querySelector('.shortcut-btn-stop-queue-count')).toBeNull();

    fireEvent.click(stop);
    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
    }));
  });

  it('uses Stop to cancel when there are no appendable queued messages', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const stop = screen.getByRole('button', { name: /^stop$/i });
    expect(stop.querySelector('.shortcut-btn-stop-queue-count')).toBeNull();
    fireEvent.click(stop);

    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
    }));
  });

  it('restores queued messages in their original order when an active-turn append is rejected', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'restore after rejection' },
            { clientMessageId: 'msg-2', text: 'remains queued behind it' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getAllByRole('button', { name: 'transport_queue_append' })[0]);
    const mutation = ws.send.mock.calls.at(-1)?.[0] as { commandId: string };
    expect(screen.queryByText('restore after rejection')).toBeNull();

    await act(async () => {
      // A newer authoritative snapshot can arrive while provider admission is
      // pending. It omits the reserved row and adds a newly queued message;
      // rollback must reconstruct the original prefix before that new tail.
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'append-inflight-queue-update',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'queued',
            queueEpoch: 'queue-epoch-append',
            queueAuthorityId: 'queue-authority-append',
            pendingMessageVersion: 2,
            pendingMessageEntries: [
              { clientMessageId: 'msg-2', text: 'remains queued behind it', status: 'queued' },
              { clientMessageId: 'msg-3', text: 'arrived during append', status: 'queued' },
            ],
          },
        },
      });
    });
    expect([...document.querySelectorAll('.controls-queued-item-text')].map((node) => node.textContent)).toEqual([
      'remains queued behind it',
      'arrived during append',
    ]);

    await act(async () => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: mutation.commandId,
        status: 'error',
        error: 'provider does not support append',
      });
    });

    expect(screen.getByText('restore after rejection')).toBeDefined();
    expect([...document.querySelectorAll('.controls-queued-item-text')].map((node) => node.textContent)).toEqual([
      'restore after rejection',
      'remains queued behind it',
      'arrived during append',
    ]);
    expect(screen.getByText('provider does not support append')).toBeDefined();
  });

  it('remembers queued transport message visibility per session and defaults to visible', () => {
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessages: ['queued send', 'second queued send'],
      transportPendingMessageEntries: [
        { clientMessageId: 'msg-1', text: 'queued send' },
        { clientMessageId: 'msg-2', text: 'second queued send' },
      ],
    });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('queued send')).toBeDefined();
    expect(screen.getByText('second queued send')).toBeDefined();
    expect(screen.queryByText('2 queued · showing latest only')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    expect(screen.getByRole('button', { name: '2 queued' })).toBeDefined();
    cleanup();

    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByRole('button', { name: '2 queued' })).toBeDefined();
    expect(screen.queryByText('queued send')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /2 queued/i }));
    expect(screen.getByText('queued send')).toBeDefined();
    expect(screen.getByText('second queued send')).toBeDefined();
  });

  it('edits a queued transport message through the queue controls', () => {
    const ws = makeWs();
    const runningSession = makeSession({
      name: 'qwen-session',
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
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /edit/i }));
    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.textContent).toBe('queued send');

    input.textContent = 'edited queued send';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.edit_queued_message',
      sessionName: 'qwen-session',
      clientMessageId: 'msg-1',
      text: 'edited queued send',
      commandId: expect.any(String),
    }));
    expect(screen.getByText('edited queued send')).toBeDefined();
    expect(screen.queryByText('queued send')).toBeNull();
  });

  it('removes a queued transport message through the queue controls', () => {
    const ws = makeWs();
    const runningSession = makeSession({
      name: 'qwen-session',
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
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.undo_queued_message',
      sessionName: 'qwen-session',
      clientMessageId: 'msg-1',
      commandId: expect.any(String),
    }));
    expect(screen.queryByText('queued send')).toBeNull();
  });

  it('keeps a queued row visible when no authoritative delete command can be sent', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-not-deleted', text: 'still authoritative' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );
    ws.send.mockClear();
    ws.send.mockImplementation(() => { throw new Error('socket rotated'); });

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.undo_queued_message',
      clientMessageId: 'msg-not-deleted',
    }));
    expect(screen.getByText('still authoritative')).toBeDefined();
  });

  it('renders the daemon authoritative failed state after bounded recovery is exhausted', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'idle',
          transportPendingMessageEntries: [],
          failedMessageEntries: [
            { clientMessageId: 'msg-exhausted', text: 'could not deliver after restart' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('could not deliver after restart')).toBeDefined();
    expect(screen.getByLabelText('sendFailedLabel')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /retrySend/i }));
    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      text: 'could not deliver after restart',
      commandId: expect.any(String),
    }));
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.undo_queued_message',
      clientMessageId: 'msg-exhausted',
      commandId: expect.any(String),
    }));
    expect(screen.queryByLabelText('sendFailedLabel')).toBeNull();
  });

  it('keeps a failed row non-appendable when a later authoritative snapshot replaces an optimistic overlay', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 1,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          failedMessageEntries: [
            { clientMessageId: 'failed-authoritative', text: 'old failed text' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'new optimistic send';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'authoritative-failed-refresh',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 2,
            pendingMessageEntries: [
              { clientMessageId: 'authoritative-pending', text: 'still pending' },
            ],
            failedMessageEntries: [
              { clientMessageId: 'failed-authoritative', text: 'new failed text' },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByText('new failed text')).toBeDefined());
    const failedRow = screen.getByText('new failed text').closest('.controls-queued-item');
    expect(failedRow).toBeTruthy();
    expect(within(failedRow as HTMLElement).getByLabelText('sendFailedLabel')).toBeDefined();
    expect(within(failedRow as HTMLElement).getByRole('button', { name: 'retrySend' })).toBeDefined();
    expect(within(failedRow as HTMLElement).queryByRole('button', { name: 'transport_queue_append' })).toBeNull();
    expect(within(failedRow as HTMLElement).queryByRole('button', { name: /edit/i })).toBeNull();
  });

  it('lets an authoritative realtime snapshot clear failed rows from stale session props', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 3,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          failedMessageEntries: [
            { clientMessageId: 'stale-failed', text: 'stale failed card' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('stale failed card')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'qwen-session',
          project: 'my-project',
          role: 'brain',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 4,
          transportPendingMessageVersion: 4,
          pendingMessageEntries: [],
          transportPendingMessageEntries: [],
          failedMessageEntries: [],
        }],
      });
    });

    await waitFor(() => expect(screen.queryByText('stale failed card')).toBeNull());
    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
  });

  it('keeps a failed-row delete hidden until an authoritative snapshot removes that id', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 5,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          failedMessageEntries: [
            { clientMessageId: 'failed-being-deleted', text: 'failed delete stays hidden' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    expect(screen.queryByText('failed delete stays hidden')).toBeNull();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'authoritative-failed-still-present',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 3,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 6,
            pendingMessageEntries: [],
            failedMessageEntries: [
              { clientMessageId: 'failed-being-deleted', text: 'failed delete stays hidden' },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.queryByText('failed delete stays hidden')).toBeNull());
  });

  it('shows Send failed in the queue header instead of waiting to append when all queued entries are failed', () => {
    const ws = makeWs();
    const { container } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [],
          pendingMessageEntries: [],
          transportPendingMessageVersion: 8,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          failedMessageEntries: [
            {
              clientMessageId: 'task-pair-nudge:tsk_8697b50d26:nudge:1',
              text: 'expired append nudge',
              status: 'failed',
              failureReason: 'expired',
              deliveryMode: 'append',
            },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const header = container.querySelector('.controls-queued-header');
    expect(header).toBeTruthy();
    expect(header?.textContent).toContain('sendFailedLabel');
    expect(header?.textContent).not.toContain('transport_append_pending');
  });

  it('reflects active queued append delivery in the queue header when failed and queued entries coexist', () => {
    const ws = makeWs();
    const { container } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            {
              clientMessageId: 'queued-append-1',
              text: 'active append message',
              status: 'queued',
              deliveryMode: 'append',
            },
          ],
          transportPendingMessageVersion: 9,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          failedMessageEntries: [
            {
              clientMessageId: 'failed-append-1',
              text: 'expired append nudge',
              status: 'failed',
              failureReason: 'expired',
              deliveryMode: 'append',
            },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const header = container.querySelector('.controls-queued-header');
    expect(header).toBeTruthy();
    expect(header?.textContent).toContain('transport_append_pending');
    expect(header?.textContent).not.toContain('sendFailedLabel');
  });

  it('does not resurrect an absent card when not-found follows its authoritative queue snapshot', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'stale-append-id', text: 'stale append card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };
    expect(append.commandId).toBeTruthy();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'authoritative-after-not-found',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 3,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 8,
            pendingMessageEntries: [],
            failedMessageEntries: [],
            queueReconcilesCommandId: append.commandId,
          },
        },
      });
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
      });
    });

    await waitFor(() => expect(screen.queryByText('stale append card')).toBeNull());
    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
  });

  it('does not resurrect an absent card when ONLY the not-found ack arrives', async () => {
    // The field shape: the queue text was not in transport-queue.sqlite and the
    // daemon reported totalPendingCount=0, yet the card was still on screen and
    // clicking append answered "Queued message not found" and put the ghost
    // back. The authoritative snapshot travelled on a best-effort timeline
    // frame; only the ack is reliable/replayable. Drop the timeline frame and
    // the reconciliation signal is gone, so rollback restores the ghost.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-append-id', text: 'ghost append card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };
    expect(append.commandId).toBeTruthy();

    act(() => {
      // No timeline.event at all. The ack alone carries the authority.
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost append card')).toBeNull());
    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
  });

  it('keeps the real survivor when ONLY the not-found ack arrives for a partly missing append', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-id', text: 'ghost card' },
            { clientMessageId: 'survivor-id', text: 'survivor card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [
          {
            clientMessageId: 'survivor-id',
            text: 'survivor card',
            status: 'queued',
            placement: 'normal',
            ordinal: 0,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
    expect(screen.queryByText('survivor card')).not.toBeNull();
  });

  it('does not restore a pre-click ghost when newer authority landed before a delayed not-found ack', async () => {
    // P1. Click at v7, so the rollback holds a pre-click queue that still lists
    // the ghost. A newer authoritative v9 snapshot then lands WITHOUT
    // queueReconcilesCommandId -- an ordinary broadcast, correct and accepted.
    // The not-found ack finally arrives carrying v8: its snapshot is rightly
    // rejected as stale, which means it is not treated as reconciliation, and
    // the error rollback then restored the v7 ghost on top of v9 -- stamping it
    // with v9's version so it looked authoritative. Authority that moved on
    // after the click supersedes the rollback.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-id', text: 'ghost card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'newer-authority-v9-empty',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 9,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 9,
            pendingMessageEntries: [],
            failedMessageEntries: [],
          },
        },
      });
    });

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
  });

  it('keeps the newer authority survivor exactly once when a delayed not-found ack is stale', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-id', text: 'ghost card' },
            { clientMessageId: 'survivor-id', text: 'survivor card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'newer-authority-v9-survivor',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 9,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 9,
            pendingMessageEntries: [
              {
                clientMessageId: 'survivor-id',
                text: 'survivor card',
                status: 'queued',
                placement: 'normal',
                ordinal: 0,
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            failedMessageEntries: [],
          },
        },
      });
    });

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
    expect(screen.getAllByText('survivor card')).toHaveLength(1);
  });

  it.each(['subsession.created', 'subsession.created.batch'] as const)(
    'supersedes append rollback when empty queue authority arrives via %s and parent rerenders',
    async (carrier) => {
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          activeSession={makeTransportSession({
            name: 'deck_sub_qwen',
            agentType: 'qwen',
            state: 'running',
            transportPendingMessageEntries: [
              { clientMessageId: 'ghost-id', text: 'ghost card' },
            ],
            transportPendingMessageVersion: 7,
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
      const append = ws.send.mock.calls.find(([payload]) => (
        payload?.type === 'session.append_queued_messages'
      ))?.[0] as { commandId: string };

      act(() => {
        const targetItem = {
          type: 'subsession.created',
          id: 'qwen',
          sessionName: 'deck_sub_qwen',
          sessionType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 9,
          pendingMessageEntries: [],
          failedMessageEntries: [],
        };
        const unrelatedItem = {
          ...targetItem,
          id: 'other',
          sessionName: 'deck_sub_other',
          pendingMessageEntries: [
            { clientMessageId: 'other-id', text: 'unrelated card' },
          ],
        };
        ws.emit(
          carrier === 'subsession.created'
            ? targetItem
            : { type: carrier, items: [unrelatedItem, targetItem] },
        );
      });

      view.rerender(
        <SessionControls
          ws={ws as any}
          activeSession={makeTransportSession({
            name: 'deck_sub_qwen',
            agentType: 'qwen',
            state: 'running',
            transportPendingMessageEntries: [],
            transportPendingMessageVersion: 9,
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      act(() => {
        ws.emit({
          type: 'command.ack',
          session: 'deck_sub_qwen',
          commandId: append.commandId,
          status: 'error',
          error: 'Queued message not found',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 8,
          pendingMessageEntries: [],
          failedMessageEntries: [],
          queueReconcilesCommandId: append.commandId,
        });
      });

      await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
      expect(screen.queryByText('unrelated card')).toBeNull();
    },
  );

  it.each(['subsession.created', 'subsession.created.batch'] as const)(
    'preserves surviving entries without resurrecting removed ghost across %s',
    async (carrier) => {
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          activeSession={makeTransportSession({
            name: 'deck_sub_qwen',
            agentType: 'qwen',
            state: 'running',
            transportPendingMessageEntries: [
              { clientMessageId: 'ghost-id', text: 'ghost card' },
              { clientMessageId: 'survivor-id', text: 'survivor card' },
            ],
            transportPendingMessageVersion: 7,
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getAllByRole('button', { name: 'transport_queue_append' })[0]);
      const append = ws.send.mock.calls.find(([payload]) => (
        payload?.type === 'session.append_queued_messages'
      ))?.[0] as { commandId: string };

      const survivorEntry = {
        clientMessageId: 'survivor-id',
        text: 'survivor card',
        createdAt: 1,
        updatedAt: 1,
      };
      act(() => {
        const targetItem = {
          type: 'subsession.created',
          id: 'qwen',
          sessionName: 'deck_sub_qwen',
          sessionType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 9,
          pendingMessageEntries: [survivorEntry],
          failedMessageEntries: [],
        };
        ws.emit(
          carrier === 'subsession.created'
            ? targetItem
            : { type: carrier, items: [targetItem] },
        );
      });

      view.rerender(
        <SessionControls
          ws={ws as any}
          activeSession={makeTransportSession({
            name: 'deck_sub_qwen',
            agentType: 'qwen',
            state: 'running',
            transportPendingMessageEntries: [survivorEntry],
            transportPendingMessageVersion: 9,
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      act(() => {
        ws.emit({
          type: 'command.ack',
          session: 'deck_sub_qwen',
          commandId: append.commandId,
          status: 'error',
          error: 'Queued message not found',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 8,
          pendingMessageEntries: [],
          failedMessageEntries: [],
          queueReconcilesCommandId: append.commandId,
        });
      });

      await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
      expect(screen.getAllByText('survivor card')).toHaveLength(1);
    },
  );

  it('ignores unrelated sessions and stale-version batch items in subsession.created.batch', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_qwen',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'active-id', text: 'active v7 card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-2',
          queueAuthorityId: 'queue-authority-2',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    act(() => {
      ws.emit({
        type: 'subsession.created.batch',
        items: [
          {
            type: 'subsession.created',
            id: 'other',
            sessionName: 'deck_sub_other',
            sessionType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
            queueEpoch: 'queue-epoch-2',
            queueAuthorityId: 'queue-authority-other',
            pendingMessageVersion: 10,
            pendingMessageEntries: [{ clientMessageId: 'other-id', text: 'other session card' }],
            failedMessageEntries: [],
          },
          {
            type: 'subsession.created',
            id: 'qwen',
            sessionName: 'deck_sub_qwen',
            sessionType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
            queueEpoch: 'queue-epoch-2',
            queueAuthorityId: 'queue-authority-2',
            pendingMessageVersion: 6,
            pendingMessageEntries: [],
            failedMessageEntries: [],
          },
        ],
      });
    });

    await waitFor(() => expect(screen.getByText('active v7 card')).toBeTruthy());
    expect(screen.queryByText('other session card')).toBeNull();
  });

  it('supersedes the append rollback when the newer authority arrived via session_list', async () => {
    // The audit named session_list alongside session.state as a carrier of
    // uncorrelated authority. Supersession must not depend on which frame
    // carried the snapshot, so assert the same P1 ordering through session_list.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-id', text: 'ghost card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'qwen-session',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 9,
          pendingMessageEntries: [],
          failedMessageEntries: [],
        }],
      });
    });

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
  });

  it('does not restore a pre-click ghost across an accepted queue reset to a new epoch', async () => {
    // A runtime recreate resets the queue to a fresh epoch/authority. That
    // snapshot IS accepted because it declares a recognized resetReason, and a
    // not-found ack still in flight from the old epoch must not reinstate
    // anything the reset retired.
    //
    // Honest scope: this is a regression guard, NOT proof of the supersession
    // rule. It also passes on the pre-fix implementation, because the accepted
    // reset already clears the optimistic layer by itself. The two cases that
    // do discriminate are the v9 empty and v9 survivor tests above.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-id', text: 'ghost card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'accepted-queue-reset',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 8,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-2',
            queueAuthorityId: 'queue-authority-2',
            pendingMessageVersion: 0,
            pendingMessageEntries: [],
            failedMessageEntries: [],
            resetReason: 'runtime_recreated',
          },
        },
      });
    });

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
  });

  it('fails closed on a stale pendingMessageVersion instead of clearing valid cards', async () => {
    // Version 6 is older than the rendered 7: a late or replayed ack must not roll the queue backwards.
    //
    // Discriminating shape: the rejected snapshot OMITS `kept-card-id`. If the
    // epoch/authority/version gate were bypassed and the snapshot applied, that
    // card would be retired by authority it has no right to exercise.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'appended-card-id', text: 'appended card' },
            { clientMessageId: 'kept-card-id', text: 'kept card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 6,
      });
    });

    await waitFor(() => expect(screen.queryByText('kept card')).not.toBeNull());
  });

  it('fails closed on a cross-epoch ack snapshot with no recognized reset', async () => {
    // A different epoch reusing the same authority id is unexplained history, not newer truth.
    //
    // Discriminating shape: the rejected snapshot OMITS `kept-card-id`. If the
    // epoch/authority/version gate were bypassed and the snapshot applied, that
    // card would be retired by authority it has no right to exercise.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'appended-card-id', text: 'appended card' },
            { clientMessageId: 'kept-card-id', text: 'kept card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
        queueEpoch: 'queue-epoch-2',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 9,
      });
    });

    await waitFor(() => expect(screen.queryByText('kept card')).not.toBeNull());
  });

  it('fails closed when the ack authority id does not match the rendered queue', async () => {
    // Same epoch, different authority means two writers for one queue, so neither may clear the other's cards.
    //
    // Discriminating shape: the rejected snapshot OMITS `kept-card-id`. If the
    // epoch/authority/version gate were bypassed and the snapshot applied, that
    // card would be retired by authority it has no right to exercise.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'appended-card-id', text: 'appended card' },
            { clientMessageId: 'kept-card-id', text: 'kept card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-2',
        pendingMessageVersion: 9,
      });
    });

    await waitFor(() => expect(screen.queryByText('kept card')).not.toBeNull());
  });

  it('keeps only the authoritative survivor when a multi-append selection is partly missing', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'missing-selected', text: 'missing selected card' },
            { clientMessageId: 'real-selected', text: 'real selected card' },
          ],
          transportPendingMessageVersion: 11,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'authoritative-partial-not-found',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 4,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 12,
            pendingMessageEntries: [
              { clientMessageId: 'real-selected', text: 'real selected card' },
            ],
            failedMessageEntries: [],
            queueReconcilesCommandId: append.commandId,
          },
        },
      });
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
      });
    });

    await waitFor(() => expect(screen.queryByText('missing selected card')).toBeNull());
    expect(screen.getAllByText('real selected card')).toHaveLength(1);
  });

  it('keeps mixed queue actions authoritative across refresh and late failure frames', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          queueEpoch: 'queue-epoch-current',
          queueAuthorityId: 'queue-authority-current',
          transportPendingMessageVersion: 12,
          transportPendingMessageEntries: [
            { clientMessageId: 'live-append-card', text: 'still truly appendable' },
          ],
          failedMessageEntries: [
            { clientMessageId: 'obsolete-retry-card', text: 'obsolete retry must retire' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByRole('button', { name: 'transport_queue_append' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'retrySend' })).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'authoritative-mixed-v13', sessionId: 'qwen-session', type: 'session.state',
          ts: Date.now(), seq: 13, epoch: 1, source: 'daemon', confidence: 'high',
          payload: {
            state: 'running', queueEpoch: 'queue-epoch-current', queueAuthorityId: 'queue-authority-current',
            pendingMessageVersion: 13,
            pendingMessageEntries: [{ clientMessageId: 'live-append-card', text: 'still truly appendable' }],
            failedMessageEntries: [],
          },
        },
      });
      // A reconnect can replay an older session_list, and an outbox can deliver
      // an old error ack afterwards. Neither is queue authority over v13.
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'qwen-session', project: 'my-project', role: 'brain', agentType: 'qwen',
          state: 'running', runtimeType: 'transport', queueEpoch: 'queue-epoch-current',
          queueAuthorityId: 'queue-authority-current', pendingMessageVersion: 12,
          transportPendingMessageVersion: 12,
          transportPendingMessageEntries: [{ clientMessageId: 'live-append-card', text: 'still truly appendable' }],
          failedMessageEntries: [{ clientMessageId: 'obsolete-retry-card', text: 'obsolete retry must retire' }],
        }],
      });
      ws.emit({
        type: 'command.ack', session: 'qwen-session', commandId: 'obsolete-retry-card',
        status: 'error', error: 'late delivery failure',
      });
    });

    await waitFor(() => expect(screen.queryByText('obsolete retry must retire')).toBeNull());
    expect(screen.queryByRole('button', { name: 'retrySend' })).toBeNull();
    expect(screen.getByText('still truly appendable')).toBeDefined();
    expect(screen.getByRole('button', { name: 'transport_queue_append' })).toBeDefined();
  });

  it('sends the backend undo when deleting a still-local optimistic queue entry', () => {
    // Regression: an optimistic entry is queued locally the instant you send it,
    // but the daemon has ALSO already enqueued it (the WS enqueue is ordered
    // before any delete). Deleting it during the window before the authoritative
    // snapshot echoes back used to remove ONLY the local copy and skip the backend
    // undo — so the message stayed queued server-side and reappeared on the next
    // snapshot. The delete must always reach the backend.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={vi.fn()}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'delete me from the backend too';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('delete me from the backend too')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.undo_queued_message',
      sessionName: 'qwen-session',
      clientMessageId: expect.any(String),
      commandId: expect.any(String),
    }));
    expect(screen.queryByText('delete me from the backend too')).toBeNull();
  });

  it('keeps a deleted item hidden while a stale multi-item queue snapshot remains', () => {
    const ws = makeWs();
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessages: ['same queued text', 'same queued text'],
      transportPendingMessageEntries: [
        { clientMessageId: 'msg-1', text: 'same queued text' },
        { clientMessageId: 'msg-2', text: 'same queued text' },
      ],
    });
    render(
      <SessionControls
        ws={ws as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getAllByText('same queued text')).toHaveLength(2);
    fireEvent.click(screen.getAllByRole('button', { name: /delete/i })[0]);

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.undo_queued_message',
      sessionName: 'qwen-session',
      clientMessageId: 'msg-1',
      commandId: expect.any(String),
    }));
    // The parent session snapshot still contains both ids until the daemon's
    // deletion event arrives. The local tombstone must prevent msg-1 from being
    // merged straight back, which previously made Delete appear to do nothing.
    expect(screen.getAllByText('same queued text')).toHaveLength(1);
  });

  it('restores a tombstoned queue item when deletion is rejected', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'first queued text' },
            { clientMessageId: 'msg-2', text: 'second queued text' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getAllByRole('button', { name: /delete/i })[0]);
    expect(screen.queryByText('first queued text')).toBeNull();
    const mutation = ws.send.mock.calls.at(-1)?.[0] as { commandId: string };

    await act(async () => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: mutation.commandId,
        status: 'error',
        error: 'Queued message not found',
      });
    });

    expect(screen.getByText('first queued text')).toBeDefined();
    expect(screen.getByText('second queued text')).toBeDefined();
  });

  it('edits and cancels unsent local queued outbox entries atomically offline so reconnect never sends stale text', async () => {
    const ws = makeWs({ connected: false });
    ws.sendSessionCommandUrgent = vi.fn(() => { throw new Error('WebSocket not connected'); });
    ws.sendSessionCommand = vi.fn(() => { throw new Error('WebSocket not connected'); });
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
    });

    render(
      <SessionControls
        ws={ws as any}
        connected={false}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    // Send offline while busy (no serverId -> stays pure local unsent in outbox).
    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'draft one';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('draft one')).toBeDefined();

    // Edit unsent local entry -> composer loads text, re-submit updates outbox atomically.
    fireEvent.click(screen.getByRole('button', { name: /edit/i }));
    input.textContent = 'draft edited';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.queryByText('draft one')).toBeNull();
    expect(screen.getByText('draft edited')).toBeDefined();

    // Cancel unsent local entry -> removed from outbox so reconnect never sends it!
    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    expect(screen.queryByText('draft edited')).toBeNull();

    // Also verify retryable daemon_error keeps a queued card pending (not failed).
    cleanup();
    const ws2 = makeWs({ connected: true });
    ws2.sendSessionCommandUrgent = vi.fn();
    ws2.sendSessionCommand = vi.fn();
    render(
      <SessionControls
        ws={ws2 as any}
        connected={true}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );
    const input2 = screen.getByRole('textbox') as HTMLDivElement;
    input2.textContent = 'retryable daemon error msg';
    fireEvent.input(input2);
    fireEvent.keyDown(input2, { key: 'Enter', shiftKey: false });
    const sentCmdId = (ws2.sendSessionCommandUrgent.mock.calls.at(-1)?.[1] as { commandId?: string })?.commandId;
    expect(sentCmdId).toBeTruthy();

    await act(async () => {
      ws2.emit({
        type: 'command.failed',
        session: 'qwen-session',
        commandId: sentCmdId,
        reason: 'daemon_error',
        retryable: true,
      });
    });
    expect(screen.getByText('retryable daemon error msg')).toBeDefined();
    expect(document.querySelector('.queued-message-status-failed')).toBeNull();
  });

  it('protects a live-WS queued send when disconnect occurs immediately before any ack and empty reconnect snapshot arrives', async () => {
    const ws = makeWs({ connected: true });
    ws.sendSessionCommandUrgent = vi.fn();
    ws.sendSessionCommand = vi.fn();
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
    });

    render(
      <SessionControls
        ws={ws as any}
        connected={true}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'written then dropped';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('written then dropped')).toBeDefined();
    const firstPayload = ws.sendSessionCommandUrgent.mock.calls[0]?.[1] as { commandId: string };
    expect(firstPayload?.commandId).toBeTruthy();

    // Immediately disconnect before any ACK/echo/command.failed arrives.
    ws.connected = false;
    await act(async () => {
      ws.emit({ type: 'daemon.disconnected' });
    });

    // Empty authoritative reconnect snapshot arrives -> MUST NOT swallow the card!
    await act(async () => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'state-empty-after-drop',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now() + 10,
          seq: 2,
          epoch: 2,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-2',
            queueAuthorityId: 'queue-authority-2',
            pendingMessageVersion: 2,
            pendingMessageEntries: [],
          },
        },
      });
    });
    expect(screen.getByText('written then dropped')).toBeDefined();

    // Reconnect replays exact original commandId!
    ws.connected = true;
    await act(async () => {
      ws.emit({ type: 'daemon.reconnected' });
      await new Promise((r) => setTimeout(r, 80));
    });
    const replayed = ws.sendSessionCommandUrgent.mock.calls.filter((c) => (c[1] as { commandId?: string })?.commandId === firstPayload.commandId);
    expect(replayed.length).toBeGreaterThanOrEqual(2);
  });

});
