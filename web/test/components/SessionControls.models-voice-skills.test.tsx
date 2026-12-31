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

describe('SessionControls (models, voice & skills)', () => {
  afterEach(() => setupSessionControlsAfterEach(__resetPrefCacheForTests));
  beforeEach(() => setupSessionControlsBeforeEach());

  it('opens the quick input panel when the quick trigger is clicked', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByText('quick-panel-send')).toBeNull();
    fireEvent.click(screen.getByTitle('title'));
    expect(screen.getByText('quick-panel-send')).toBeDefined();
  });

  it('shows thinking control for codex-sdk and sends /thinking command', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          effort: 'medium',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^medium$/i }));
    // Menu items render as "○ <Label>" / "● <Label>" with a formatted label
    // (e.g. "○ High", "○ Extra High"). Use an exact string match so we hit
    // "High" and not "Extra High" (which `/high/i` would also match).
    fireEvent.click(screen.getByRole('button', { name: '○ High' }));

    expectSendPayload(ws, {
      sessionName: 'codex-sdk-session',
      text: '/thinking high',
    });
  });

  it('updates shared participant thinking from authoritative broadcasts instead of staying high', () => {
    const ws=makeWs();
    const session=makeSession({name:'shared-thinking',agentType:'codex-sdk',runtimeType:'transport',effort:'high',
      sharedState:{effectiveRole:'participant',status:'active'}});
    const view=render(<SessionControls ws={ws as any} serverId="shared-server" activeSession={session} quickData={makeQuickData() as any} />);
    fireEvent.click(screen.getByRole('button',{name:/^high$/i}));
    fireEvent.click(screen.getByRole('button',{name:'○ Max'}));
    expectSendPayload(ws,{sessionName:'shared-thinking',text:'/thinking max'});
    // A send/receipt alone is not proof that the daemon accepted the setting.
    expect(screen.getByRole('button',{name:/^high$/i})).toBeDefined();
    for(const effort of ['max','xhigh','medium'] as const) {
      view.rerender(<SessionControls ws={ws as any} serverId="shared-server" activeSession={{...session,effort}} quickData={makeQuickData() as any} />);
      expect(screen.getByRole('button',{name:new RegExp(`^${effort}$`,'i')})).toBeDefined();
      expect(screen.queryByRole('button',{name:/^high$/i})).toBeNull();
    }
  });

  it('renders the selected Codex model effort metadata, including Max and Ultra', async () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-effort-metadata',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-6-luna',
          effort: 'high',
        })}
        quickData={makeQuickData() as any}
      />,
    );
    const request = await waitFor(() => {
      const found = ws.send.mock.calls
        .map((call) => call[0])
        .find((message) => message?.type === 'transport.list_models' && message?.agentType === 'codex-sdk');
      expect(found).toBeDefined();
      return found;
    });
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: request.requestId,
      models: [
        { id: 'gpt-6-luna', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { id: 'gpt-6-sol', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
      ],
    }));

    fireEvent.click(screen.getByRole('button', { name: /^high$/i }));
    expect(Array.from(document.querySelectorAll('.shortcuts-model .menu-dropdown .menu-item')).map((item) => item.textContent?.trim())).toEqual([
      '○ Low', '○ Medium', '● High', '○ Extra High', '○ Max',
    ]);
    expect(screen.queryByRole('button', { name: '○ Minimal' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '○ Max' }));
    expectSendPayload(ws, { sessionName: 'codex-effort-metadata', text: '/thinking max' });

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-effort-metadata',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-6-sol',
          effort: 'high',
        })}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^high$/i }));
    expect(Array.from(document.querySelectorAll('.shortcuts-model .menu-dropdown .menu-item')).map((item) => item.textContent?.trim())).toEqual([
      '○ Low', '○ Medium', '● High', '○ Extra High', '○ Max', '○ Ultra — thinking_ultra_hint',
    ]);
  });

  it('renders the exact gpt-5.5 effort menu without unsupported levels', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-gpt55-effort-metadata',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.5',
          effort: 'high',
        })}
        quickData={makeQuickData() as any}
      />,
    );
    const request = await waitFor(() => {
      const found = ws.send.mock.calls
        .map((call) => call[0])
        .find((message) => message?.type === 'transport.list_models' && message?.agentType === 'codex-sdk');
      expect(found).toBeDefined();
      return found;
    });
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: request.requestId,
      models: [{ id: 'gpt-5.5', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'] }],
    }));
    fireEvent.click(screen.getByRole('button', { name: /^high$/i }));
    expect(Array.from(document.querySelectorAll('.shortcuts-model .menu-dropdown .menu-item')).map((item) => item.textContent?.trim())).toEqual([
      '○ Low', '○ Medium', '● High', '○ Extra High',
    ]);
    expect(screen.queryByRole('button', { name: '○ Minimal' })).toBeNull();
    expect(screen.queryByRole('button', { name: '○ Max' })).toBeNull();
    expect(screen.queryByRole('button', { name: /○ Ultra/ })).toBeNull();
  });

  it('uses the main-session model command for a worker-role process Codex session', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'deck_project_worker',
          role: 'w1',
          agentType: 'codex',
          runtimeType: 'process',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^○ gpt-5\.6$/i }));

    expectSendPayload(ws, {
      sessionName: 'deck_project_worker',
      text: '/model gpt-5.6 medium',
    });
    expect(ws.subSessionSetModel).not.toHaveBeenCalled();
  });

  it('uses the structured restart command only for a real process Codex sub-session', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'deck_sub_process_worker',
          role: 'w1',
          agentType: 'codex',
          runtimeType: 'process',
          activeModel: 'gpt-5.4',
          projectDir: '/repo',
        })}
        subSessionId="process-worker"
        onSubStop={vi.fn()}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^○ gpt-5\.6$/i }));

    expect(ws.subSessionSetModel).toHaveBeenCalledWith('deck_sub_process_worker', 'gpt-5.6', '/repo');
    expect(gatherSendCalls(ws)).toEqual([]);
  });

  it('uses saved codex model preference as a legacy fallback for model-less codex-sdk sessions', () => {
    localStorage.setItem('imcodes-codex-model', 'gpt-5.5');

    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByRole('button', { name: /^gpt-5.5$/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /^default$/i })).toBeNull();
  });

  it('does not let saved codex model preference override confirmed codex-sdk session metadata', () => {
    localStorage.setItem('imcodes-codex-model', 'gpt-5.5');

    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByRole('button', { name: /^gpt-5.4$/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /^gpt-5.5$/i })).toBeNull();
  });

  it('prefers dynamically discovered codex-sdk models over the static fallback list', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: 'codex-sdk' });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: request?.requestId,
      models: [
        { id: 'gpt-5.5', name: 'GPT-5.5', supportsReasoningEffort: true },
        { id: 'gpt-5.5-mini', name: 'GPT-5.5 Mini' },
      ],
      defaultModel: 'gpt-5.5',
      isAuthenticated: true,
    }));

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    fireEvent.click(screen.getAllByRole('button', { name: /gpt-5.5/i })[0]!);

    expectSendPayload(ws, {
      sessionName: 'codex-sdk-session',
      text: '/model gpt-5.5',
    });
  });

  it('force-refreshes codex-sdk models when opening the picker', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models'
        && call[0]?.agentType === 'codex-sdk'
        && call[0]?.force === true
    ))).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));

    const forcedRequest = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models'
        && call[0]?.agentType === 'codex-sdk'
        && call[0]?.force === true
    ))?.[0];
    expect(forcedRequest).toMatchObject({
      type: 'transport.list_models',
      agentType: 'codex-sdk',
      force: true,
    });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: forcedRequest?.requestId,
      models: [
        { id: 'runtime-new-model', name: 'Runtime New Model' },
      ],
      defaultModel: 'runtime-new-model',
      isAuthenticated: true,
    }));

    await waitFor(() => expect(screen.getByRole('button', { name: /runtime-new-model/i })).toBeDefined());
  });

  it('retries codex-sdk model discovery after websocket reconnect', async () => {
    const ws = makeWs();
    ws.connected = false;
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')).toBeUndefined();

    ws.connected = true;
    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: 'codex-sdk' });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: request?.requestId,
      models: [
        { id: 'gpt-5.5', name: 'GPT-5.5' },
      ],
      defaultModel: 'gpt-5.5',
      isAuthenticated: true,
    }));

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    expect(screen.getByRole('button', { name: /gpt-5.5/i })).toBeDefined();
  });

  it('closes the model selector on outside touchstart before mobile click synthesis', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    await waitFor(() => expect(document.querySelector('.menu-dropdown')).toBeTruthy());
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.touchStart(document.body);

    await waitFor(() => expect(document.querySelector('.menu-dropdown')).toBeFalsy());
  });

  it('shows a model selector for copilot-sdk and sends /model', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'copilot-sdk-session',
          agentType: 'copilot-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    fireEvent.click(screen.getByRole('button', { name: /gpt-5.4-mini/i }));

    expectSendPayload(ws, {
      sessionName: 'copilot-sdk-session',
      text: '/model gpt-5.4-mini',
    });
  });

  it('lets a shared participant use models, Thinking, Quick Audit, and Team but not automatic supervision', async () => {
    const ws = makeWs();
    fetchSupervisorDefaultsMock.mockResolvedValue({
      backend: 'codex-sdk',
      model: 'gpt-5.4',
      timeoutMs: 30_000,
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
    patchSessionSupervisionMock.mockResolvedValue({
      supervision: {
        mode: 'supervised',
        backend: 'codex-sdk',
        model: 'gpt-5.4',
        timeoutMs: 30_000,
        promptVersion: 'supervision_decision_v1',
        maxParseRetries: 1,
        maxAutoContinueStreak: 2,
        maxAutoContinueTotal: 0,
      },
    });
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv-shared"
        activeSession={makeSession({
          name: 'shared-copilot-session',
          agentType: 'copilot-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
          effort: 'medium',
          sharedState: { effectiveRole: 'participant', status: 'active' },
        })}
        sessions={[
          makeSession({
            name: 'shared-copilot-session',
            agentType: 'copilot-sdk',
            runtimeType: 'transport',
          }),
        ]}
        quickData={makeQuickData() as any}
      />,
    );

    const modelButton = screen.getByRole('button', { name: /^gpt-5.4$/i }) as HTMLButtonElement;
    expect(modelButton.disabled).toBe(false);
    const actionsButton = screen.getByTitle('actions') as HTMLButtonElement;
    expect(actionsButton.disabled).toBe(false);
    fireEvent.click(actionsButton);
    const participantMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(within(participantMenu).getByRole('button', { name: 'Restart' })).toBeTruthy();
    expect(within(participantMenu).queryByRole('button', { name: 'Stop' })).toBeNull();
    fireEvent.click(actionsButton);
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TRANSPORT_MSG.LIST_MODELS,
      sessionName: 'shared-copilot-session',
      agentType: 'copilot-sdk',
    }));

    fireEvent.click(modelButton);
    fireEvent.click(screen.getByRole('button', { name: /gpt-5.4-mini/i }));

    expectSendPayload(ws, {
      sessionName: 'shared-copilot-session',
      text: '/model gpt-5.4-mini',
    });

    const thinkingButton = screen.getByRole('button', { name: /^medium$/i }) as HTMLButtonElement;
    expect(thinkingButton.disabled).toBe(false);
    fireEvent.click(thinkingButton);
    fireEvent.click(screen.getByRole('button', { name: '○ High' }));
    expectSendPayload(ws, {
      sessionName: 'shared-copilot-session',
      text: '/thinking high',
    });

    fireEvent.click(actionsButton);
    const quickAuditMenuItem = screen.getByTestId('peer-audit-menu-item') as HTMLButtonElement;
    expect(quickAuditMenuItem.disabled).toBe(false);
    fireEvent.click(quickAuditMenuItem);
    expect(screen.getByTestId('peer-audit-modal')).toBeDefined();
    fireEvent.click(screen.getByTestId('peer-audit-overlay'));

    expect(screen.queryByRole('button', { name: /^Auto$/ })).toBeNull();
    expect(patchSessionSupervisionMock).not.toHaveBeenCalled();
    expect(patchSessionMock).not.toHaveBeenCalled();
    expect(patchSubSessionMock).not.toHaveBeenCalled();

    const teamButton = screen.getByRole('button', { name: /^Team$/ }) as HTMLButtonElement;
    const teamSettingsButton = screen.getByRole('button', { name: 'settings_button' }) as HTMLButtonElement;
    expect(teamButton.disabled).toBe(false);
    expect(teamSettingsButton.disabled).toBe(false);
    fireEvent.click(teamButton);
    expect(screen.getByTestId('p2p-dropdown')).toBeDefined();
  });

  it('keeps participant controls disabled for a shared viewer', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'viewer-copilot-session',
          agentType: 'copilot-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
          effort: 'medium',
          sharedState: { effectiveRole: 'viewer', status: 'active' },
        })}
        serverId="srv-shared"
        quickData={makeQuickData() as any}
      />,
    );

    const modelButton = screen.getByRole('button', { name: /^gpt-5.4$/i }) as HTMLButtonElement;
    expect(modelButton.disabled).toBe(true);
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: TRANSPORT_MSG.LIST_MODELS,
    }));
    expect((screen.getByRole('button', { name: /^medium$/i }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('quick-skills-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('peer-audit-icon')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Auto$/ })).toBeNull();
    expect((screen.getByRole('button', { name: /^Team$/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'settings_button' }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector('.menu-dropdown')).toBeFalsy();
    expect(gatherSendCalls(ws)).toHaveLength(0);
  });

  it('keeps the owner composer writable when viewer shares are outgoing', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'shared-owner-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          sharedState: { effectiveRole: 'viewer', status: 'active', outgoing: true },
        })}
        serverId="srv-owner"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.getAttribute('contenteditable')).toBe('true');
    input.textContent = 'owner message after sharing windows';
    fireEvent.input(input);
    const send = screen.getByRole('button', { name: /send/i }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expectSendPayload(ws, {
      sessionName: 'shared-owner-session',
      text: 'owner message after sharing windows',
    });
  });

  it('keeps the third outgoing shared window writable after switching across three coexisting sessions', () => {
    const ws = makeWs();
    const sharedSessions = [1, 2, 3].map((index) => makeSession({
      name: `shared-owner-session-${index}`,
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      sharedState: {
        effectiveRole: index === 1 ? 'participant' : 'viewer',
        status: 'active',
        outgoing: true,
      },
    }));
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={sharedSessions[0]}
        sessions={sharedSessions}
        serverId="srv-owner"
        quickData={makeQuickData() as any}
      />,
    );

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={sharedSessions[1]}
        sessions={sharedSessions}
        serverId="srv-owner"
        quickData={makeQuickData() as any}
      />,
    );
    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={sharedSessions[2]}
        sessions={sharedSessions}
        serverId="srv-owner"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.getAttribute('contenteditable')).toBe('true');
    input.textContent = 'third shared window remains live';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    expectSendPayload(ws, {
      sessionName: 'shared-owner-session-3',
      text: 'third shared window remains live',
    });
  });

  it('shows a model selector for cursor-headless and sends /model', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'cursor-headless-session',
          agentType: 'cursor-headless',
          runtimeType: 'transport',
          activeModel: 'composer-2.5-fast',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByTestId('session-model-trigger'));
    fireEvent.click(screen.getByRole('button', { name: /composer-2\.5$/i }));

    expectSendPayload(ws, {
      sessionName: 'cursor-headless-session',
      text: '/model composer-2.5',
    });
  });

  it('force-loads OpenCode SDK models and sends /model from the active session picker', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'opencode-sdk-session',
          agentType: 'opencode-sdk',
          runtimeType: 'transport',
          activeModel: 'opencode/pickle',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models'
        && call[0]?.agentType === 'opencode-sdk'
        && call[0]?.force === true
    ))?.[0];
    expect(request).toMatchObject({
      type: 'transport.list_models',
      agentType: 'opencode-sdk',
      force: true,
    });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'opencode-sdk',
      requestId: request?.requestId,
      models: [
        { id: 'opencode/pickle', name: 'OpenCode · Pickle' },
        { id: 'anthropic/claude-sonnet-4-5', name: 'Anthropic · Claude Sonnet 4.5' },
      ],
      defaultModel: 'opencode/pickle',
      isAuthenticated: true,
    }));

    const modelBtn = screen.getByRole('button', { name: /^pickle$/i });
    expect(modelBtn.getAttribute('title')).toBe('Model: opencode/pickle');
    fireEvent.click(modelBtn);
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: /anthropic\/claude-sonnet-4-5/i }));

    expectSendPayload(ws, {
      sessionName: 'opencode-sdk-session',
      text: '/model anthropic/claude-sonnet-4-5',
    });
  });

  it('shows dynamically discovered kimi-sdk models and sends /model', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'kimi-sdk-session',
          agentType: 'kimi-sdk',
          runtimeType: 'transport',
          activeModel: 'moonshot-v1-auto',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: 'kimi-sdk' });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'kimi-sdk',
      requestId: request?.requestId,
      models: [
        { id: 'moonshot-v1-auto', name: 'Moonshot Auto' },
        { id: 'moonshot-v1-auto,thinking', name: 'Moonshot Auto Thinking' },
      ],
      defaultModel: 'moonshot-v1-auto,thinking',
      isAuthenticated: true,
    }));

    const modelBtn = screen.getByRole('button', { name: /^v1-auto$/i });
    expect(modelBtn.getAttribute('title')).toBe('Model: moonshot-v1-auto');
    fireEvent.click(modelBtn);
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: /moonshot-v1-auto,thinking/i }));

    expectSendPayload(ws, {
      sessionName: 'kimi-sdk-session',
      text: '/model moonshot-v1-auto,thinking',
    });
  });

  it('force-loads Hermes models and sends /model from the active session picker', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'hermes-session',
          agentType: HERMES_AGENT_PROVIDER_ID,
          runtimeType: 'transport',
          activeModel: 'nous-free',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models'
      && call[0]?.agentType === HERMES_AGENT_PROVIDER_ID
      && call[0]?.force === true
    ))?.[0];
    expect(request).toMatchObject({
      type: 'transport.list_models',
      agentType: HERMES_AGENT_PROVIDER_ID,
      force: true,
    });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: HERMES_AGENT_PROVIDER_ID,
      requestId: request?.requestId,
      models: [
        { id: 'nous-free', name: 'Nous Free' },
        { id: 'minimax-oauth', name: 'MiniMax OAuth' },
      ],
      defaultModel: 'nous-free',
      isAuthenticated: true,
    }));

    fireEvent.click(screen.getByRole('button', { name: /^nous-free$/i }));
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: /minimax-oauth/i }));

    expectSendPayload(ws, {
      sessionName: 'hermes-session',
      text: '/model minimax-oauth',
    });
  });

  it('exposes the model picker for deepseek-harness despite its empty catalogue', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'deepseek-harness-session',
          agentType: 'deepseek-harness',
          runtimeType: 'transport',
          activeModel: 'deepseek-reasoner',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: 'deepseek-harness' });

    // `dsh` resolves provider routes from its own ~/.dsh config, so the daemon
    // always answers with an empty catalogue. The picker must still surface the
    // effective model — otherwise the daemon's /model plumbing is unreachable.
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'deepseek-harness',
      requestId: request?.requestId,
      models: [],
    }));

    expect(screen.getByRole('button', { name: /^deepseek-reasoner$/i })).toBeDefined();
  });

  it('loads and switches Pi models inside the active third-party provider preset', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'pi-minimax-session',
          agentType: 'pi',
          runtimeType: 'transport',
          ccPreset: 'minimax',
          requestedModel: 'MiniMax-M2.7',
          activeModel: 'MiniMax-M2.7',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = await waitFor(() => {
      const found = ws.send.mock.calls
        .map((call) => call[0])
        .find((message) => message?.type === 'transport.list_models' && message?.agentType === 'pi');
      expect(found).toMatchObject({ ccPreset: 'minimax' });
      return found;
    });
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'pi',
      ccPreset: 'minimax',
      requestId: request.requestId,
      models: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-M3' }],
      defaultModel: 'MiniMax-M2.7',
    }));

    fireEvent.click(screen.getByRole('button', { name: /^MiniMax-M2\.7$/i }));
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: /MiniMax-M3/i }));
    expectSendPayload(ws, { sessionName: 'pi-minimax-session', text: '/model MiniMax-M3' });
  });

  it('shows only dynamically discovered grok-sdk models and sends /model', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'grok-sdk-session',
          agentType: 'grok-sdk',
          runtimeType: 'transport',
          activeModel: 'grok-build',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: 'grok-sdk' });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'grok-sdk',
      requestId: request?.requestId,
      models: [
        { id: 'grok-build', name: 'Grok Build' },
        { id: 'grok-build-fast', name: 'Grok Build Fast' },
      ],
      defaultModel: 'grok-build',
      isAuthenticated: true,
    }));

    fireEvent.click(screen.getByRole('button', { name: /^grok-build$/i }));
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: /grok-build-fast/i }));

    expectSendPayload(ws, {
      sessionName: 'grok-sdk-session',
      text: '/model grok-build-fast',
    });
  });

  it('keeps the Antigravity footer dropdown populated when a refresh throws', () => {
    const ws = Object.assign(makeWs(), { requestTransportModels: () => { throw new Error('offline probe'); } });
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'agy-refresh-failed', agentType: AGY_SDK_PROVIDER_ID, runtimeType: 'transport', activeModel: 'gemini-3.8-flash-high' })} quickData={makeQuickData() as any} />);
    const modelBtn = screen.getByRole('button', { name: /^flash$/i });
    expect(modelBtn.getAttribute('title')).toBe('Model: gemini-3.8-flash-high');
    fireEvent.click(modelBtn);
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    expect(within(menu).getByRole('button', { name: /gemini-3\.8-flash-high/i })).toBeDefined();
  });

  it('shows only dynamically discovered agy-sdk models and sends /model', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'agy-sdk-session',
          agentType: AGY_SDK_PROVIDER_ID,
          runtimeType: 'transport',
          activeModel: 'gemini-2.5-pro',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: AGY_SDK_PROVIDER_ID });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: AGY_SDK_PROVIDER_ID,
      requestId: request?.requestId,
      models: [
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
        { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      ],
      defaultModel: 'gemini-2.5-pro',
      isAuthenticated: true,
    }));

    const modelBtn = screen.getByRole('button', { name: /^2\.5-pro$/i });
    expect(modelBtn.getAttribute('title')).toBe('Model: gemini-2.5-pro');
    fireEvent.click(modelBtn);
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    expect(within(menu).queryByRole('button', { name: /gemini-4-argon-medium/i })).toBeNull();
    expect(within(menu).getAllByRole('button')).toHaveLength(2);
    fireEvent.click(within(menu).getByRole('button', { name: /gemini-2\.5-flash/i }));

    expectSendPayload(ws, {
      sessionName: 'agy-sdk-session',
      text: '/model gemini-2.5-flash',
    });
    expect(loadAgyModelPreference()).toBe('gemini-2.5-flash');
    expect(loadAgyModelPreference('agy-sdk-session')).toBe('gemini-2.5-flash');
    expect(localStorage.getItem('imcodes-agy-model')).toBeNull();
    expect(localStorage.getItem('imcodes-agy-model:agy-sdk-session')).toBeNull();
  });

  it('shortens long multi-segment agy-sdk model labels on the selector pill while keeping full IDs in title and /model commands', async () => {
    const ws = makeWs();
    const session = makeSession({
      name: 'agy-long-model-session',
      agentType: AGY_SDK_PROVIDER_ID,
      runtimeType: 'transport',
      activeModel: 'gemini-4-hydrogen-high',
      requestedModel: 'gemini-4-hydrogen-high',
    });
    render(
      <SessionControls
        ws={ws as any}
        activeSession={session}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: AGY_SDK_PROVIDER_ID,
      requestId: request?.requestId,
      models: [
        { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen High' },
        { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon High' },
      ],
      defaultModel: 'gemini-4-hydrogen-high',
      isAuthenticated: true,
    }));

    const pill = screen.getByRole('button', { name: /^hydrogen-high$/i });
    expect(pill.getAttribute('title')).toBe('Model: gemini-4-hydrogen-high');
    expect(session.activeModel).toBe('gemini-4-hydrogen-high');
    expect(session.requestedModel).toBe('gemini-4-hydrogen-high');

    fireEvent.click(pill);
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    expect(within(menu).getByRole('button', { name: /gemini-4-hydrogen-high/i })).toBeDefined();
    fireEvent.click(within(menu).getByRole('button', { name: /gemini-4-argon-high/i }));

    expectSendPayload(ws, {
      sessionName: 'agy-long-model-session',
      text: '/model gemini-4-argon-high',
    });
  });


  describe('Stop button haptic feedback', () => {
    it('triggers haptic feedback once when clicking .shortcut-btn-stop directly without queued messages', () => {
      const hapticSpy = vi.spyOn(haptics, 'triggerHaptic');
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
              transportPendingMessageEntries: [],
            })}
            quickData={makeQuickData() as any}
          />,
        );

        const stop = screen.getByRole('button', { name: /^stop$/i });
        fireEvent.click(stop);

        expect(hapticSpy).toHaveBeenCalledWith('medium', 20);
        expect(hapticSpy).toHaveBeenCalledTimes(1);
      } finally {
        hapticSpy.mockRestore();
      }
    });

    it('triggers haptic feedback on pointerDown and prevents double-trigger on synthetic click', () => {
      const hapticSpy = vi.spyOn(haptics, 'triggerHaptic');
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
              transportPendingMessageEntries: [],
            })}
            quickData={makeQuickData() as any}
          />,
        );

        const stop = screen.getByRole('button', { name: /^stop$/i });
        fireEvent.pointerDown(stop);
        expect(hapticSpy).toHaveBeenCalledWith('medium', 20);
        expect(hapticSpy).toHaveBeenCalledTimes(1);

        fireEvent.click(stop, { detail: 1 });
        expect(hapticSpy).toHaveBeenCalledTimes(1);
      } finally {
        hapticSpy.mockRestore();
      }
    });

    it('triggers haptic feedback when pressing stop with queued messages without duplicate on synthetic click', () => {
      const hapticSpy = vi.spyOn(haptics, 'triggerHaptic');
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
                { clientMessageId: 'msg-haptic-1', text: 'queued for haptic stop' },
              ],
            })}
            quickData={makeQuickData() as any}
          />,
        );

        const stop = screen.getByRole('button', { name: /^stop$/i });
        fireEvent.pointerDown(stop);
        expect(hapticSpy).toHaveBeenCalledWith('medium', 20);
        expect(hapticSpy).toHaveBeenCalledTimes(1);

        fireEvent.click(stop, { detail: 1 });
        expect(hapticSpy).toHaveBeenCalledTimes(1);
      } finally {
        hapticSpy.mockRestore();
      }
    });

    it('pressing Escape key does NOT trigger haptic feedback', () => {
      const hapticSpy = vi.spyOn(haptics, 'triggerHaptic');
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
            })}
            quickData={makeQuickData() as any}
          />,
        );

        const input = screen.getByRole('textbox') as HTMLDivElement;
        input.focus();
        fireEvent.keyDown(input, { key: 'Escape' });

        expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
        expect(hapticSpy).not.toHaveBeenCalled();
      } finally {
        hapticSpy.mockRestore();
      }
    });
  });

  describe('inline voice auto-expand, tail scroll, and network error auto-stop', () => {
    it('auto-expands desktop composer past sharedComposerHeight during/after inline dictation, scrolls to tail, and restores height on clear or manual resize', () => {
      localStorage.setItem(COMPOSER_HEIGHT_STORAGE_KEY, '72');
      let onErrorCb: ((err: string) => void) | undefined;
      voiceOverlayMock.startListening = vi.fn(async (onResult, onListeningChange, onError) => {
        voiceOverlayMock.onResult = onResult;
        voiceOverlayMock.onListeningChange = onListeningChange ?? null;
        onErrorCb = onError;
        onListeningChange?.(true);
        return true;
      });
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          connected
          activeSession={makeSession({ name: 'deck_brain', state: 'idle' })}
          quickData={makeQuickData() as any}
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      expect(input.style.height).toBe('72px');
      expect(input.style.maxHeight).toBe('72px');
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(false);

      let fakeScrollHeight = 72;
      Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => fakeScrollHeight });
      Object.defineProperty(input, 'clientHeight', { configurable: true, get: () => 240 });

      act(() => input.focus());
      const mic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
      expect(mic).toBeTruthy();
      fireEvent.click(mic);
      expect(mic.classList.contains('btn-voice-inline-active')).toBe(true);
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(true);
      expect(input.style.height).toBe('auto');
      expect(input.style.minHeight).toBe('72px');
      expect(input.style.maxHeight).toBe('240px');

      fakeScrollHeight = 320;
      act(() => {
        voiceOverlayMock.onResult?.('line1\nline2\nline3\nline4\nline5', false);
      });
      expect(input.scrollTop).toBe(320);

      // Network failure auto-stops inline voice cleanly, preserves dictated text + expanded state + scroll position, and shows clear warning
      fakeScrollHeight = 360;
      act(() => {
        onErrorCb?.('ws_heartbeat_timeout');
      });
      expect(mic.classList.contains('btn-voice-inline-active')).toBe(false);
      expect(mic.getAttribute('aria-pressed')).toBe('false');
      expect(input.textContent).toBe('line1\nline2\nline3\nline4\nline5');
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(true);
      expect(input.style.height).toBe('auto');
      expect(input.scrollTop).toBe(360);
      expect(document.body.textContent).toContain('network_error_stopped');

      // Manual resize restores explicit sharedComposerHeight lock
      const resizeEdge = screen.getByRole('separator', { name: 'Resize message input from top edge' });
      fireEvent.keyDown(resizeEdge, { key: 'ArrowUp' });
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(false);
      expect(input.style.height).not.toBe('auto');

      // Re-start and send -> clearing composer resets expanded class back to stored sharedComposerHeight
      fireEvent.click(mic);
      act(() => {
        voiceOverlayMock.onResult?.('after resize dictation', true);
      });
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: /send/i }));
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(false);
      expect(input.style.maxHeight).toBe(input.style.height);
    });

    it('expands compact subcard and mobile composers for inline voice, keeps tail scrolled even when unfocused, and warns if startListening returns false', async () => {
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          compact
          activeSession={makeSession({ name: 'deck_sub_1', state: 'idle' })}
          quickData={makeQuickData() as any}
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      let subScrollHeight = 40;
      Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => subScrollHeight });
      Object.defineProperty(input, 'clientHeight', { configurable: true, get: () => 160 });

      act(() => input.focus());
      const mic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
      expect(mic).toBeTruthy();
      fireEvent.click(mic);
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(true);

      act(() => input.blur());
      subScrollHeight = 280;
      act(() => {
        voiceOverlayMock.onResult?.('compact line 1\ncompact line 2\ncompact line 3', false);
      });
      expect(input.scrollTop).toBe(280);

      // Stopping while unfocused still scrolls to tail and keeps expanded class
      subScrollHeight = 310;
      fireEvent.click(mic);
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(true);
      expect(input.scrollTop).toBe(310);
      view.unmount();

      // Mobile startListening returning false without onError -> auto-stops and surfaces clear warning
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      voiceOverlayMock.startListening = vi.fn(async () => false);
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'deck_brain', state: 'idle' })}
          quickData={makeQuickData() as any}
        />,
      );
      const mobileInput = screen.getByRole('textbox') as HTMLDivElement;
      act(() => mobileInput.focus());
      const mobileMic = document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
      expect(mobileMic).toBeTruthy();
      fireEvent.click(mobileMic);
      await waitFor(() => expect(mobileMic.classList.contains('btn-voice-inline-active')).toBe(false));
      expect(document.body.textContent).toContain('network_error_stopped');
    });

    it('scrolls to caretAfterSegment rather than suffix end during unfocused stop and draining results when a long multi-line suffix exists', () => {
      const ws = makeWs();
      const longSuffix = Array.from({ length: 12 }, (_, i) => `suffix-line-${i}`).join('\n');
      render(
        <SessionControls
          ws={ws as any}
          connected
          activeSession={makeSession({ name: 'deck_brain', state: 'idle' })}
          quickData={makeQuickData() as any}
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      const fullInitial = `prefix ${longSuffix}`;
      input.textContent = fullInitial;
      fireEvent.input(input);
      Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => 600 });
      Object.defineProperty(input, 'clientHeight', { configurable: true, get: () => 120 });
      vi.spyOn(input, 'getBoundingClientRect').mockReturnValue({
        top: 100, bottom: 220, left: 0, right: 300, width: 300, height: 120, x: 0, y: 100, toJSON: () => ({}),
      } as DOMRect);

      // Place caret after "prefix " (offset 7, before long multi-line suffix)
      act(() => input.focus());
      const sel = window.getSelection()!;
      const initRange = document.createRange();
      initRange.setStart(input.firstChild as Text, 7);
      initRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(initRange);

      const origGetClientRects = Range.prototype.getClientRects;
      Range.prototype.getClientRects = function () {
        const containerText = this.startContainer.textContent ?? '';
        // When measuring near the end of dictated segment (before long suffix), report rect below root bottom (260..280)
        if (this.startOffset > 7 && this.startOffset < containerText.indexOf('suffix-line-0') + 2) {
          const top = 260 - input.scrollTop;
          const bottom = 280 - input.scrollTop;
          return [{ top, bottom, left: 10, right: 20, width: 10, height: 20, x: 10, y: top, toJSON: () => ({}) }] as unknown as DOMRectList;
        }
        return origGetClientRects.call(this);
      };

      try {
        const mic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
        fireEvent.click(mic);
        act(() => {
          voiceOverlayMock.onResult?.('dictated middle', false);
        });

        // Blur, stop (entering drain), and receive a draining trailing update -> must stay anchored at dictated position (~68), NOT jump to scrollHeight (600)
        act(() => input.blur());
        sel.removeAllRanges();
        input.scrollTop = 0;
        fireEvent.click(mic);
        expect(input.scrollTop).toBe(68);

        input.scrollTop = 0;
        act(() => {
          voiceOverlayMock.onResult?.('dictated middle final', true);
        });
        expect(input.scrollTop).toBe(68);
        expect(input.scrollTop).toBeLessThan(200);
        expect(sel.rangeCount).toBe(0);
      } finally {
        Range.prototype.getClientRects = origGetClientRects;
      }
    });

    it('launches inline composer voice for pendingVoiceOpenNonce when enabled, waits through inputDisabled until enabled, focuses if already active, and falls back once when unavailable', async () => {
      const onConsumed = vi.fn();
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          connected
          activeSession={null}
          quickData={makeQuickData() as any}
          pendingVoiceOpenNonce={1}
          onPendingVoiceOpenConsumed={onConsumed}
        />,
      );

      // While inputDisabled (!hasSession), nonce MUST NOT be consumed or discarded; voice waits until composer is enabled.
      expect(onConsumed).not.toHaveBeenCalled();
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'voice-overlay-close' })).toBeNull();

      // Once active enabled session mounts with the same nonce (1), inline voice starts immediately and consumes nonce 1.
      view.rerender(
        <SessionControls
          ws={ws as any}
          connected
          activeSession={makeSession({ name: 'voice-enabled' })}
          quickData={makeQuickData() as any}
          pendingVoiceOpenNonce={1}
          onPendingVoiceOpenConsumed={onConsumed}
        />,
      );
      await waitFor(() => expect(onConsumed).toHaveBeenCalledWith(1));
      await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole('button', { name: 'voice-overlay-close' })).toBeNull();
      const input = screen.getByRole('textbox') as HTMLDivElement;
      expect(document.activeElement).toBe(input);

      // Triggering another nonce while inline voice is already active focuses composer without restarting VoiceInput or opening VoiceOverlay.
      act(() => input.blur());
      expect(document.activeElement).not.toBe(input);
      view.rerender(
        <SessionControls
          ws={ws as any}
          connected
          activeSession={makeSession({ name: 'voice-enabled' })}
          quickData={makeQuickData() as any}
          pendingVoiceOpenNonce={3}
          onPendingVoiceOpenConsumed={onConsumed}
        />,
      );
      await waitFor(() => expect(onConsumed).toHaveBeenCalledWith(3));
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: 'voice-overlay-close' })).toBeNull();
      expect(document.activeElement).toBe(input);

      // Stop inline voice, then simulate unavailable VoiceInput -> falls back once per nonce to VoiceOverlay.
      const activeMic = document.querySelector('.btn-voice-inline-active') as HTMLButtonElement;
      expect(activeMic).toBeTruthy();
      fireEvent.click(activeMic);
      await waitFor(() => expect(document.querySelector('.btn-voice-inline-active')).toBeNull());

      voiceOverlayMock.inputAvailable = false;
      try {
        view.rerender(
          <SessionControls
            ws={ws as any}
            connected
            activeSession={makeSession({ name: 'voice-enabled' })}
            quickData={makeQuickData() as any}
            pendingVoiceOpenNonce={4}
            onPendingVoiceOpenConsumed={onConsumed}
          />,
        );
        await waitFor(() => expect(onConsumed).toHaveBeenCalledWith(4));
        expect(screen.getByRole('button', { name: 'voice-overlay-close' })).toBeTruthy();
        expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);

        // Closing VoiceOverlay and re-rendering with the same nonce does not re-open it.
        fireEvent.click(screen.getByRole('button', { name: 'voice-overlay-close' }));
        expect(screen.queryByRole('button', { name: 'voice-overlay-close' })).toBeNull();
        view.rerender(
          <SessionControls
            ws={ws as any}
            connected
            activeSession={makeSession({ name: 'voice-enabled' })}
            quickData={makeQuickData() as any}
            pendingVoiceOpenNonce={4}
            onPendingVoiceOpenConsumed={onConsumed}
          />,
        );
        expect(screen.queryByRole('button', { name: 'voice-overlay-close' })).toBeNull();
      } finally {
        voiceOverlayMock.inputAvailable = true;
        view.unmount();
      }
    });

    it('applies non-blocking polishTranscriptViaNativePro after inline voice stop without overwriting manual edits or sent messages', async () => {
      const polishTranscript = vi.fn();
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
        Plugins: {
          ImcodesPro: {
            polishTranscript,
          },
        },
      });
      mockI18n.resolvedLanguage = 'en';

      try {
        const ws = makeWs();
        const view = render(
          <SessionControls
            ws={ws as any}
            connected
            activeSession={makeSession({ name: 'voice-polish', project: 'codedeck' })}
            quickData={makeQuickData() as any}
          />,
        );

        const input = screen.getByRole('textbox') as HTMLDivElement;

        // 1. Whitespace-only dictation skips native polish completely.
        act(() => input.focus());
        fireEvent.click(document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1));
        act(() => {
          voiceOverlayMock.onResult?.('   ', true);
        });
        fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.stopListening).toHaveBeenCalledTimes(1));
        expect(polishTranscript).not.toHaveBeenCalled();

        // 2. Non-empty inline dictation polishes only the dictated segment, preserving prefix & suffix.
        let resolveSegmentPolish!: (value: { text: string }) => void;
        polishTranscript.mockImplementationOnce(
          () => new Promise<{ text: string }>((resolve) => {
            resolveSegmentPolish = resolve;
          }),
        );
        input.textContent = 'prefix  suffix';
        fireEvent.input(input);
        const sel = window.getSelection()!;
        const caretRange = document.createRange();
        caretRange.setStart(input.firstChild as Text, 7);
        caretRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(caretRange);

        fireEvent.click(document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2));
        act(() => {
          voiceOverlayMock.onResult?.('raw words', false);
        });
        expect(input.textContent).toBe('prefix raw words suffix');
        fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
        await waitFor(() => expect(polishTranscript).toHaveBeenCalledTimes(1));
        expect(polishTranscript).toHaveBeenLastCalledWith({
          text: 'raw words',
          project: 'codedeck',
          language: 'en',
        });

        await act(async () => {
          resolveSegmentPolish({ text: 'Polished words.' });
          await Promise.resolve();
        });
        await waitFor(() => expect(input.textContent).toBe('prefix Polished words. suffix'));

        // 3. Manual composer edit while polish is in-flight prevents overwriting the user's edit.
        let resolveEditedPolish!: (value: { text: string }) => void;
        polishTranscript.mockImplementationOnce(
          () => new Promise<{ text: string }>((resolve) => {
            resolveEditedPolish = resolve;
          }),
        );
        input.textContent = '';
        fireEvent.input(input);
        act(() => input.focus());
        fireEvent.click(document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(3));
        act(() => {
          voiceOverlayMock.onResult?.('rough draft', true);
        });
        fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
        await waitFor(() => expect(polishTranscript).toHaveBeenCalledTimes(2));

        input.textContent = 'manual replacement';
        fireEvent.input(input);
        await act(async () => {
          resolveEditedPolish({ text: 'Stale polish' });
          await Promise.resolve();
        });
        expect(input.textContent).toBe('manual replacement');

        // 4. Synchronous send while polish is in-flight sends immediately and does not resurrect text in composer.
        let resolveSentPolish!: (value: { text: string }) => void;
        polishTranscript.mockImplementationOnce(
          () => new Promise<{ text: string }>((resolve) => {
            resolveSentPolish = resolve;
          }),
        );
        input.textContent = '';
        fireEvent.input(input);
        act(() => input.focus());
        fireEvent.click(document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(4));
        act(() => {
          voiceOverlayMock.onResult?.('send immediately', true);
        });
        fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
        await waitFor(() => expect(polishTranscript).toHaveBeenCalledTimes(3));

        fireEvent.click(screen.getByRole('button', { name: /send/i }));
        expectLastSendPayload(ws, { sessionName: 'voice-polish', text: 'send immediately' });
        expect(input.textContent).toBe('');

        await act(async () => {
          resolveSentPolish({ text: 'Send immediately, polished.' });
          await Promise.resolve();
        });
        expect(input.textContent).toBe('');

        // 5. Rejected polish call fails open quietly and preserves raw dictated text.
        polishTranscript.mockRejectedValueOnce(new Error('apple-intelligence-unavailable'));
        act(() => input.focus());
        fireEvent.click(document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(5));
        act(() => {
          voiceOverlayMock.onResult?.('keep raw text', true);
        });
        fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
        await waitFor(() => expect(polishTranscript).toHaveBeenCalledTimes(4));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(input.textContent).toBe('keep raw text');
        view.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it('caches mobile composer computed styles and avoids redundant scrollHeight reflows on vertical-only viewport resize', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const origGetComputedStyle = window.getComputedStyle;
    let scrollHeightReads = 0;
    let getComputedStyleReads = 0;
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-reflow-cache"
        activeSession={makeTransportSession({ name: 'transport-mobile-reflow-cache' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    Object.defineProperty(input, 'scrollHeight', {
      configurable: true,
      get: () => {
        scrollHeightReads += 1;
        return 37;
      },
    });
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((elt, pseudo) => {
      if (elt === input) getComputedStyleReads += 1;
      return origGetComputedStyle.call(window, elt, pseudo);
    });

    try {
      // First styled input caches computed lineHeight/padding and measures scrollHeight at most once.
      input.textContent = 'hello';
      fireEvent.input(input);
      expect(getComputedStyleReads).toBe(1);
      expect(scrollHeightReads).toBe(1);
      expect(container.querySelector('.controls-mobile-multiline')).toBeNull();

      // Vertical-only resize (soft keyboard animation) must not trigger composer reflows.
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 520 });
      fireEvent(window, new Event('resize'));
      expect(getComputedStyleReads).toBe(1);
      expect(scrollHeightReads).toBe(1);

      // Clearing styled input (childNodes === 0) exits cleanly without extra getComputedStyle/scrollHeight reads.
      input.textContent = '';
      fireEvent.input(input);
      expect(getComputedStyleReads).toBe(1);
      expect(scrollHeightReads).toBe(1);
    } finally {
      styleSpy.mockRestore();
    }
  });

  it('remeasures mobile composer on nested <br> structural edits and composer clientWidth changes despite identical textContent, child count, and innerWidth', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    let scrollHeightValue = 37;
    let clientWidthValue = 320;
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-structural-edit"
        activeSession={makeTransportSession({ name: 'transport-mobile-structural-edit' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    Object.defineProperty(input, 'clientWidth', { configurable: true, get: () => clientWidthValue });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });

    // Initial two-child inline structure: textContent === 'firstsecond', childNodes.length === 2, 1 line (37px).
    input.innerHTML = '<span>first</span>second';
    fireEvent.input(input);
    expect(input.textContent).toBe('firstsecond');
    expect(input.childNodes).toHaveLength(2);
    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();

    // Nested <br> preserves textContent ('firstsecond') and top-level child count (2) while wrapping to 2 lines (60px).
    scrollHeightValue = 60;
    input.innerHTML = '<span>first<br></span>second';
    fireEvent.input(input);
    expect(input.textContent).toBe('firstsecond');
    expect(input.childNodes).toHaveLength(2);
    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();

    // Removing the nested <br> toggles controls-mobile-multiline back off.
    scrollHeightValue = 37;
    input.innerHTML = '<span>first</span>second';
    fireEvent.input(input);
    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();

    // Composer width narrowing under the same window.innerWidth (390px) triggers remeasurement cleanly.
    clientWidthValue = 210;
    scrollHeightValue = 60;
    fireEvent(window, new Event('resize'));
    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
  });

  describe('auto_dictate_on_focus preference and prompt', () => {
    beforeEach(() => {
      __resetPrefCacheForTests();
      saveUserPrefMock.mockClear();
    });

    afterEach(() => {
      __resetPrefCacheForTests();
    });

    it('surfaces non-blocking prompt on first user composer click when undecided, saves choice, and starts inline dictation if enabled', async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      getUserPrefMock.mockResolvedValue(null);
      const view = render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-null" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // Never shows before click or on programmatic focus
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      act(() => input.focus());
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

      // User click reveals non-blocking prompt
      fireEvent.click(input);
      expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

      // Clicking Enable persists true and immediately starts inline dictation
      fireEvent.click(screen.getByTestId('auto-dictate-enable-btn'));
      expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, true);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
      view.unmount();

      // Re-mount undecided and choose "No thanks" -> saves false without dictating
      __resetPrefCacheForTests();
      saveUserPrefMock.mockClear();
      voiceOverlayMock.startListening?.mockClear();
      getUserPrefMock.mockResolvedValue(null);
      render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-decline" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const input2 = screen.getByRole('textbox') as HTMLDivElement;
      fireEvent.click(input2);
      expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
      fireEvent.click(screen.getByTestId('auto-dictate-decline-btn'));
      expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, false);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
    });

    it('auto-starts inline dictation on desktop click and mobile short tap when enabled, suppresses repeat until blur after manual stop, and leaves programmatic focus untouched', async () => {
      getUserPrefMock.mockImplementation(async (key: unknown) => (
        key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? true : null
      ));

      // Desktop click flow
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      const view = render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-on" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const desktopInput = screen.getByRole('textbox') as HTMLDivElement;
      const desktopMic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;

      // Programmatic focus does not auto-start dictation
      act(() => desktopInput.focus());
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
      act(() => desktopInput.blur());

      // User click starts inline dictation
      fireEvent.click(desktopInput);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
      expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(true);

      // Manual stop while focused suppresses immediate restart on subsequent clicks inside composer
      fireEvent.click(desktopMic);
      expect(voiceOverlayMock.stopListening).toHaveBeenCalledTimes(1);
      fireEvent.click(desktopInput);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);

      // Blurring then clicking composer again restarts inline dictation
      act(() => desktopInput.blur());
      fireEvent.click(desktopInput);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
      view.unmount();

      // Mobile touch short-tap flow
      __resetPrefCacheForTests();
      voiceOverlayMock.startListening?.mockClear();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      getUserPrefMock.mockImplementation(async (key: unknown) => (
        key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? true : null
      ));
      render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-mob" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const mobInput = screen.getByRole('textbox') as HTMLDivElement;
      fireEvent.pointerDown(mobInput, { pointerId: 1, button: 0, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 20 });
      fireEvent.pointerUp(mobInput, { pointerId: 1, button: 0, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 20 });
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    });

    it('never triggers auto-dictate or prompt on non-tap pointermove, cancelled touch, or failed hold, and fires once on paired click if pointerup focus initially failed', async () => {
      const dispatchTouchPointer = (el: Element, type: string, clientX: number, clientY: number, pointerId: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(ev, { clientX, clientY, pointerId, pointerType: 'touch', isPrimary: true, button: 0 });
        fireEvent(el, ev);
      };

      // 1. pref === true: move past slop + pointercancel + failed hold do NOT start inline voice
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      getUserPrefMock.mockImplementation(async (key: unknown) => (
        key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? true : null
      ));
      const viewTrue = render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-nontap-true" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const inputTrue = screen.getByRole('textbox') as HTMLDivElement;

      // Drag / move past slop before release
      dispatchTouchPointer(inputTrue, 'pointerdown', 20, 20, 10);
      dispatchTouchPointer(inputTrue, 'pointermove', 38, 20, 10);
      dispatchTouchPointer(inputTrue, 'pointerup', 38, 20, 10);
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

      // Blur back to unfocused, then pointerCancel
      act(() => inputTrue.blur());
      dispatchTouchPointer(inputTrue, 'pointerdown', 20, 20, 11);
      dispatchTouchPointer(inputTrue, 'pointercancel', 20, 20, 11);
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

      // Paired click rescue: pointerUp fails initial focus(), then paired genuine click confirms focus and fires auto-dictate once
      act(() => inputTrue.blur());
      const origFocus = inputTrue.focus.bind(inputTrue);
      let failNextFocus = true;
      vi.spyOn(inputTrue, 'focus').mockImplementation((opts?: FocusOptions) => {
        if (failNextFocus) {
          failNextFocus = false;
          return;
        }
        origFocus(opts);
      });
      dispatchTouchPointer(inputTrue, 'pointerdown', 20, 20, 12);
      dispatchTouchPointer(inputTrue, 'pointerup', 20, 20, 12);
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
      fireEvent.click(inputTrue, { button: 0, clientX: 20, clientY: 20 });
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
      // Stop first active inline voice, blur, then verify a successful pointerUp triggers once and its trailing synthetic click does not double-trigger
      fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
      act(() => inputTrue.blur());
      dispatchTouchPointer(inputTrue, 'pointerdown', 20, 20, 13);
      dispatchTouchPointer(inputTrue, 'pointerup', 20, 20, 13);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
      fireEvent.click(inputTrue, { button: 0, clientX: 20, clientY: 20 });
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
      viewTrue.unmount();

      // 2. pref === null: move / pointercancel do NOT surface auto-dictate-prompt; paired click after focus failure DOES surface it once
      __resetPrefCacheForTests();
      voiceOverlayMock.startListening?.mockClear();
      getUserPrefMock.mockResolvedValue(null);
      render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-nontap-null" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const inputNull = screen.getByRole('textbox') as HTMLDivElement;

      dispatchTouchPointer(inputNull, 'pointerdown', 20, 20, 20);
      dispatchTouchPointer(inputNull, 'pointermove', 40, 20, 20);
      dispatchTouchPointer(inputNull, 'pointerup', 40, 20, 20);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();

      act(() => inputNull.blur());
      dispatchTouchPointer(inputNull, 'pointerdown', 20, 20, 21);
      dispatchTouchPointer(inputNull, 'pointercancel', 20, 20, 21);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();

      act(() => inputNull.blur());
      const origNullFocus = inputNull.focus.bind(inputNull);
      let failNullFocus = true;
      vi.spyOn(inputNull, 'focus').mockImplementation((opts?: FocusOptions) => {
        if (failNullFocus) {
          failNullFocus = false;
          return;
        }
        origNullFocus(opts);
      });
      dispatchTouchPointer(inputNull, 'pointerdown', 20, 20, 22);
      dispatchTouchPointer(inputNull, 'pointerup', 20, 20, 22);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      fireEvent.click(inputNull, { button: 0, clientX: 20, clientY: 20 });
      expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
    });

    it('consumes pending auto-dictate intent once on shifted outside compat click when pointerup focus failed, while ignoring fresh outside interactions and non-tap fallbacks', async () => {
      const dispatchTouchPointer = (el: Element, type: string, clientX: number, clientY: number, pointerId: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(ev, { clientX, clientY, pointerId, pointerType: 'touch', isPrimary: true, button: 0 });
        fireEvent(el, ev);
      };

      // 1. pref === true: genuine short tap where pointerup focus fails and layout shift sends paired click to outside .chat-view
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      getUserPrefMock.mockImplementation(async (key: unknown) => (
        key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? true : null
      ));
      const view1 = render(
        <div>
          <div class="chat-view" data-testid="outside-chat-view" tabIndex={-1}>messages</div>
          <SessionControls ws={makeWs() as any} serverId="srv-compat-true" activeSession={makeSession()} quickData={makeQuickData() as any} />
        </div>,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const chatView1 = screen.getByTestId('outside-chat-view');
      const input1 = screen.getByRole('textbox') as HTMLDivElement;
      const origFocus1 = input1.focus.bind(input1);
      let failOnce1 = true;
      vi.spyOn(input1, 'focus').mockImplementation((opts?: FocusOptions) => {
        if (failOnce1) {
          failOnce1 = false;
          return;
        }
        origFocus1(opts);
      });

      dispatchTouchPointer(input1, 'pointerdown', 20, 20, 31);
      dispatchTouchPointer(input1, 'pointerup', 20, 20, 31);
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

      // Shifted paired compat click lands on .chat-view -> shield confirms focus and triggers auto-dictate ONCE
      fireEvent.click(chatView1, { button: 0 });
      expect(document.activeElement).toBe(input1);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);

      // Fresh outside interaction clears any stale state and never triggers auto-dictate
      fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
      act(() => input1.blur());
      failOnce1 = true;
      dispatchTouchPointer(input1, 'pointerdown', 20, 20, 32);
      dispatchTouchPointer(input1, 'pointerup', 20, 20, 32);
      dispatchTouchPointer(chatView1, 'pointerdown', 10, 10, 33);
      fireEvent.click(chatView1, { button: 0 });
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
      view1.unmount();

      // 2. pref === null: genuine short tap where pointerup focus fails and paired compat click lands on .chat-view -> shows prompt once; non-tap pointercancel + compat click does not
      __resetPrefCacheForTests();
      voiceOverlayMock.startListening?.mockClear();
      getUserPrefMock.mockResolvedValue(null);
      render(
        <div>
          <div class="chat-view" data-testid="outside-chat-view-null" tabIndex={-1}>messages</div>
          <SessionControls ws={makeWs() as any} serverId="srv-compat-null" activeSession={makeSession()} quickData={makeQuickData() as any} />
        </div>,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const chatView2 = screen.getByTestId('outside-chat-view-null');
      const input2 = screen.getByRole('textbox') as HTMLDivElement;
      const origFocus2 = input2.focus.bind(input2);
      let failOnce2 = true;
      vi.spyOn(input2, 'focus').mockImplementation((opts?: FocusOptions) => {
        if (failOnce2) {
          failOnce2 = false;
          return;
        }
        origFocus2(opts);
      });

      // Non-tap pointercancel fallback -> outside compat click focuses without showing prompt
      dispatchTouchPointer(input2, 'pointerdown', 20, 20, 41);
      dispatchTouchPointer(input2, 'pointercancel', 20, 20, 41);
      fireEvent.click(chatView2, { button: 0 });
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();

      // Genuine short tap -> pointerup focus fails -> outside compat click confirms focus and shows prompt once
      act(() => input2.blur());
      failOnce2 = true;
      dispatchTouchPointer(input2, 'pointerdown', 20, 20, 42);
      dispatchTouchPointer(input2, 'pointerup', 20, 20, 42);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      fireEvent.click(chatView2, { button: 0 });
      expect(document.activeElement).toBe(input2);
      expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
    });

    it('never triggers auto-dictate or prompt on mobile hold-to-talk (send, cancel, edit, post-activation fail) or delayed synthetic clicks up to 450ms, while rapid subsequent short taps still work', async () => {
      const dispatchTouchPointer = (el: Element, type: string, clientX: number, clientY: number, pointerId: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(ev, { clientX, clientY, pointerId, pointerType: 'touch', isPrimary: true, button: 0 });
        fireEvent(el, ev);
      };

      const startInlineCallCount = () => (voiceOverlayMock.startListening?.mock.calls ?? []).filter(
        (args) => Boolean((args[3] as { interruptPendingStop?: boolean } | undefined)?.interruptPendingStop),
      ).length;

      const mountMobile = async (prefValue: true | null, serverId: string) => {
        __resetPrefCacheForTests();
        voiceOverlayMock.startListening?.mockClear();
        voiceOverlayMock.stopListening?.mockClear();
        voiceOverlayMock.props = null;
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
        getUserPrefMock.mockImplementation(async (key: unknown) => (
          key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? prefValue : null
        ));
        const view = render(
          <SessionControls ws={makeWs() as any} serverId={serverId} activeSession={makeSession()} quickData={makeQuickData() as any} />,
        );
        await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        return view;
      };

      // 1. pref === true: send, cancel, edit, post-activation failure + delayed synthetic clicks (100ms, 250ms, 450ms) never trigger inline auto-dictate; send/cancel never refocus; rapid subsequent tap at 150ms still works
      const viewTrue = await mountMobile(true, 'srv-hold-true');
      const inputTrue = screen.getByRole('textbox') as HTMLDivElement;
      vi.useFakeTimers();
      try {
        // (a) SEND hold
        dispatchTouchPointer(inputTrue, 'pointerdown', 180, 500, 101);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        voiceOverlayMock.onResult?.('send hold text', true);
        dispatchTouchPointer(inputTrue, 'pointerup', 180, 500, 101);
        expect(document.activeElement).not.toBe(inputTrue);
        for (const delta of [100, 150, 200]) {
          await vi.advanceTimersByTimeAsync(delta);
          fireEvent.click(inputTrue, { button: 0, clientX: 180, clientY: 500 });
          expect(document.activeElement).not.toBe(inputTrue);
          expect(document.querySelector('.btn-voice-inline-active')).toBeNull();
          expect(startInlineCallCount()).toBe(0);
        }

        // (b) CANCEL hold (slide left <= -56px)
        await vi.advanceTimersByTimeAsync(200);
        dispatchTouchPointer(inputTrue, 'pointerdown', 180, 500, 102);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        dispatchTouchPointer(inputTrue, 'pointermove', 60, 500, 102);
        dispatchTouchPointer(inputTrue, 'pointerup', 60, 500, 102);
        expect(document.activeElement).not.toBe(inputTrue);
        for (const delta of [100, 150, 200]) {
          await vi.advanceTimersByTimeAsync(delta);
          fireEvent.click(inputTrue, { button: 0, clientX: 60, clientY: 500 });
          expect(document.activeElement).not.toBe(inputTrue);
          expect(document.querySelector('.btn-voice-inline-active')).toBeNull();
          expect(startInlineCallCount()).toBe(0);
        }

        // (c) EDIT hold (slide right >= +56px) opens VoiceOverlay without activating continuous auto-dictation on delayed clicks
        await vi.advanceTimersByTimeAsync(200);
        dispatchTouchPointer(inputTrue, 'pointerdown', 180, 500, 103);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        voiceOverlayMock.onResult?.('edit hold text', true);
        dispatchTouchPointer(inputTrue, 'pointermove', 300, 500, 103);
        dispatchTouchPointer(inputTrue, 'pointerup', 300, 500, 103);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.getByText('voice-overlay-close')).toBeTruthy();
        for (const delta of [100, 150, 200]) {
          await vi.advanceTimersByTimeAsync(delta);
          fireEvent.click(inputTrue, { button: 0, clientX: 300, clientY: 500 });
          expect(document.querySelector('.btn-voice-inline-active')).toBeNull();
          expect(startInlineCallCount()).toBe(0);
        }
        fireEvent.click(screen.getByText('voice-overlay-close'));
        act(() => inputTrue.blur());
        await vi.advanceTimersByTimeAsync(200);

        // (d) Post-activation failure during active recording + delayed clicks
        let errorCb: ((err: string) => void) | undefined;
        voiceOverlayMock.startListening?.mockImplementationOnce(async (onResult, onListeningChange, onError) => {
          voiceOverlayMock.onResult = onResult;
          voiceOverlayMock.onListeningChange = onListeningChange ?? null;
          errorCb = onError;
          onListeningChange?.(true);
          return true;
        });
        dispatchTouchPointer(inputTrue, 'pointerdown', 180, 500, 104);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onResult?.('rescued hold text', true);
        act(() => { errorCb?.('network'); });
        dispatchTouchPointer(inputTrue, 'pointerup', 180, 500, 104);
        expect(inputTrue.textContent).toContain('rescued hold text');
        for (const delta of [100, 150, 200]) {
          await vi.advanceTimersByTimeAsync(delta);
          fireEvent.click(inputTrue, { button: 0, clientX: 180, clientY: 500 });
          expect(document.querySelector('.btn-voice-inline-active')).toBeNull();
          expect(startInlineCallCount()).toBe(0);
        }

        // (e) Rapid genuine short tap 150ms after a completed SEND hold STILL starts inline auto-dictation cleanly
        await vi.advanceTimersByTimeAsync(200);
        act(() => inputTrue.blur());
        dispatchTouchPointer(inputTrue, 'pointerdown', 180, 500, 105);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        voiceOverlayMock.onResult?.('quick follow up', true);
        dispatchTouchPointer(inputTrue, 'pointerup', 180, 500, 105);
        await vi.advanceTimersByTimeAsync(150);
        dispatchTouchPointer(inputTrue, 'pointerdown', 20, 20, 106);
        dispatchTouchPointer(inputTrue, 'pointerup', 20, 20, 106);
        fireEvent.click(inputTrue, { button: 0, clientX: 20, clientY: 20 });
        expect(startInlineCallCount()).toBe(1);
        expect(document.querySelector('.btn-voice-inline-active')).toBeTruthy();
      } finally {
        vi.useRealTimers();
        viewTrue.unmount();
      }

      // 2. pref === null: send hold + pre-recording permission failure hold never surface auto-dictate-prompt across delayed clicks up to 450ms; subsequent genuine short tap at 150ms still surfaces prompt cleanly
      const viewNull = await mountMobile(null, 'srv-hold-null');
      const inputNull = screen.getByRole('textbox') as HTMLDivElement;
      vi.useFakeTimers();
      try {
        // Send hold with delayed clicks
        dispatchTouchPointer(inputNull, 'pointerdown', 180, 500, 201);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        dispatchTouchPointer(inputNull, 'pointerup', 180, 500, 201);
        for (const delta of [100, 150, 200]) {
          await vi.advanceTimersByTimeAsync(delta);
          fireEvent.click(inputNull, { button: 0, clientX: 180, clientY: 500 });
          expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
          expect(document.activeElement).not.toBe(inputNull);
        }

        // Pre-recording permission failure after hold HUD activation keeps keyboard focus intact without surfacing auto-dictate-prompt
        await vi.advanceTimersByTimeAsync(200);
        let resolveStart!: (ok: boolean) => void;
        voiceOverlayMock.startListening?.mockImplementationOnce(() => new Promise<boolean>((r) => {
          resolveStart = r;
        }));
        dispatchTouchPointer(inputNull, 'pointerdown', 180, 500, 202);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        await act(async () => {
          resolveStart(false);
          await Promise.resolve();
          await Promise.resolve();
        });
        dispatchTouchPointer(inputNull, 'pointerup', 180, 500, 202);
        await vi.advanceTimersByTimeAsync(0);
        expect(document.activeElement).toBe(inputNull);
        await vi.advanceTimersByTimeAsync(100);
        fireEvent.click(inputNull, { button: 0, clientX: 180, clientY: 500 });
        await vi.advanceTimersByTimeAsync(200);
        fireEvent.click(inputNull, { button: 0, clientX: 180, clientY: 500 });
        expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();

        // Blur and wait 200ms, then send hold + 150ms rapid short tap -> prompt appears cleanly
        act(() => inputNull.blur());
        await vi.advanceTimersByTimeAsync(200);
        dispatchTouchPointer(inputNull, 'pointerdown', 180, 500, 203);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        dispatchTouchPointer(inputNull, 'pointerup', 180, 500, 203);
        await vi.advanceTimersByTimeAsync(150);
        dispatchTouchPointer(inputNull, 'pointerdown', 20, 20, 204);
        dispatchTouchPointer(inputNull, 'pointerup', 20, 20, 204);
        fireEvent.click(inputNull, { button: 0, clientX: 20, clientY: 20 });
        expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
      } finally {
        vi.useRealTimers();
        viewNull.unmount();
      }
    });

    it('renders A/I mic indicator across overlay/inline/active modes and toggles auto-dictate via mobile long-press and desktop right-click', async () => {
      // 1. Mobile: undecided null -> long-press >= 450ms toggles ON (dismissing prompt), shows A glyph across overlay/inline/active, and suppresses VoiceOverlay/tap
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      getUserPrefMock.mockResolvedValue(null);
      const mobView = render(
        <SessionControls ws={makeWs() as any} serverId="srv-mic-toggle-mob" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const mobInput = screen.getByRole('textbox') as HTMLDivElement;
      const getEmbeddedMic = () => document.querySelector('button[data-voice-trigger="embedded"]') as HTMLButtonElement;

      // Off initially in overlay mode -> no A glyph
      expect(getEmbeddedMic().getAttribute('data-auto-dictate')).toBe('false');
      expect(getEmbeddedMic().querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
      expect(getEmbeddedMic().querySelector('.voice-mic-auto-glyph')).toBeNull();

      // Focusing reveals auto-dictate prompt AND switches icon to inline with I-beam (no A glyph)
      fireEvent.click(mobInput);
      expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
      expect(getEmbeddedMic().querySelector('[data-voice-icon="inline"]')).toBeTruthy();
      expect(getEmbeddedMic().querySelector('.voice-mic-auto-glyph')).toBeNull();

      const dispatchMicPointer = (
        target: Element,
        type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'pointerleave',
        opts: { pointerId?: number; button?: number; pointerType?: string; clientX?: number; clientY?: number } = {},
      ) => {
        const pascalMap = {
          pointerdown: 'PointerDown',
          pointermove: 'PointerMove',
          pointerup: 'PointerUp',
          pointercancel: 'PointerCancel',
          pointerleave: 'PointerLeave',
        } as const;
        const eventName = `on${type}` in target ? type : pascalMap[type];
        const ev = new MouseEvent(eventName, {
          bubbles: type !== 'pointerleave',
          cancelable: true,
          button: opts.button ?? 0,
          clientX: opts.clientX ?? 20,
          clientY: opts.clientY ?? 20,
        });
        Object.defineProperty(ev, 'pointerId', { value: opts.pointerId ?? 1 });
        Object.defineProperty(ev, 'pointerType', { value: opts.pointerType ?? 'touch' });
        fireEvent(target, ev);
      };

      vi.useFakeTimers();
      try {
        // Right-button pointerDown (button=2) does not arm touch long-press
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 1, button: 2, pointerType: 'mouse', clientX: 20, clientY: 20 });
        await vi.advanceTimersByTimeAsync(500);
        expect(saveUserPrefMock).not.toHaveBeenCalled();

        // Exact Chromium counterexample: touch move > 12px -> hold 500ms -> pointerup -> compatibility click MUST NOT toggle OR activate voice
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 2, button: 0, pointerType: 'touch', clientX: 100, clientY: 100 });
        dispatchMicPointer(getEmbeddedMic(), 'pointermove', { pointerId: 2, pointerType: 'touch', clientX: 113, clientY: 100 });
        await vi.advanceTimersByTimeAsync(500);
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 2, button: 0, pointerType: 'touch', clientX: 113, clientY: 100 });
        fireEvent.click(getEmbeddedMic(), { clientX: 113, clientY: 100 });
        expect(saveUserPrefMock).not.toHaveBeenCalled();
        expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
        expect(screen.queryByText('voice-overlay-send')).toBeNull();

        // pointerCancel -> trailing compatibility click MUST NOT activate voice; subsequent fresh short tap MUST still work cleanly
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 3, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        dispatchMicPointer(getEmbeddedMic(), 'pointercancel', { pointerId: 3, pointerType: 'touch' });
        fireEvent.click(getEmbeddedMic());
        await vi.advanceTimersByTimeAsync(500);
        expect(saveUserPrefMock).not.toHaveBeenCalled();
        expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

        // Mouse leaves button bounds (< 12px move near edge) and releases outside: waiting 500ms MUST NOT trigger long-press
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 31, button: 0, pointerType: 'mouse', clientX: 20, clientY: 20 });
        dispatchMicPointer(getEmbeddedMic(), 'pointerleave', { pointerId: 31, pointerType: 'mouse', clientX: 25, clientY: 20 });
        await vi.advanceTimersByTimeAsync(500);
        expect(saveUserPrefMock).not.toHaveBeenCalled();

        // Fresh short tap right after cancelled/left presses activates voice cleanly once
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 32, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 32, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());
        expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
        // Stop active voice before continuing long-press assertions
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 33, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 33, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());
        expect(voiceOverlayMock.stopListening).toHaveBeenCalledTimes(1);
        voiceOverlayMock.startListening?.mockClear();
        voiceOverlayMock.stopListening?.mockClear();

        // Genuine touch long-press (>= 450ms) turns auto-dictation ON, dismisses prompt, shows toast, suppresses trailing contextmenu/click/VoiceOverlay
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 4, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        await vi.advanceTimersByTimeAsync(440);
        expect(saveUserPrefMock).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(20);
        expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, true);
        expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
        expect(screen.getByTestId('auto-dictate-toast').textContent).toContain('auto_dictate_enabled_toast');
        expect(getEmbeddedMic().getAttribute('data-auto-dictate')).toBe('true');
        expect(getEmbeddedMic().querySelector('[data-voice-icon="inline"] .voice-mic-auto-glyph[data-voice-auto="true"]')).toBeTruthy();

        // Synthetic touch contextmenu + pointerUp + trailing click must NOT double-toggle or open VoiceOverlay/startListening
        const cmEvt = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        fireEvent(getEmbeddedMic(), cmEvt);
        expect(cmEvt.defaultPrevented).toBe(true);
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 4, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());
        expect(saveUserPrefMock).toHaveBeenCalledTimes(1);
        expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
        expect(screen.queryByText('voice-overlay-send')).toBeNull();

        // Unfocused overlay mode keeps superscript A glyph when enabled
        act(() => mobInput.blur());
        expect(getEmbeddedMic().querySelector('[data-voice-icon="overlay"] .voice-mic-auto-glyph[data-voice-auto="true"]')).toBeTruthy();

        // Short tap (pointerDown -> pointerUp -> click < 450ms) triggers inline/overlay voice once without toggling auto-dictate
        fireEvent.click(mobInput);
        expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
        expect(getEmbeddedMic().querySelector('[data-voice-icon="active"] .voice-mic-auto-glyph[data-voice-auto="true"]')).toBeTruthy();
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 14, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        await vi.advanceTimersByTimeAsync(120);
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 14, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());
        expect(voiceOverlayMock.stopListening).toHaveBeenCalledTimes(1);
        expect(saveUserPrefMock).toHaveBeenCalledTimes(1);

        // Non-touch mouse right-click on embedded mic toggles when outside touch guard window
        await vi.advanceTimersByTimeAsync(1300);
        fireEvent.contextMenu(getEmbeddedMic(), { button: 2 });
        expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, false);
        fireEvent.contextMenu(getEmbeddedMic(), { button: 2 });
        expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, true);

        // Touch long-press + pointerup WITHOUT trailing click -> guard still suppresses immediate touch contextmenu,
        // AND once >1200ms elapses a real mouse button=2 + contextmenu toggles cleanly (no stale pointerType='touch' leak!)
        const saveBeforeNoClickHold = saveUserPrefMock.mock.calls.length;
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 141, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        await vi.advanceTimersByTimeAsync(460);
        expect(saveUserPrefMock).toHaveBeenCalledTimes(saveBeforeNoClickHold + 1);
        expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, false);
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 141, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.contextMenu(getEmbeddedMic(), { button: 2 });
        expect(saveUserPrefMock).toHaveBeenCalledTimes(saveBeforeNoClickHold + 1);
        await vi.advanceTimersByTimeAsync(1300);
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 142, button: 2, pointerType: 'mouse', clientX: 20, clientY: 20 });
        fireEvent.contextMenu(getEmbeddedMic(), { button: 2 });
        expect(saveUserPrefMock).toHaveBeenCalledTimes(saveBeforeNoClickHold + 2);
        expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, true);

        // Short tap restarts inline dictation, then long-press turns auto-dictate OFF AND stops active dictation cleanly
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 15, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 15, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());
        expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
        const saveCountBeforeDisable = saveUserPrefMock.mock.calls.length;
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 5, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        await vi.advanceTimersByTimeAsync(460);
        expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, false);
        expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
        expect(screen.getByTestId('auto-dictate-toast').textContent).toContain('auto_dictate_disabled_toast');
        expect(getEmbeddedMic().getAttribute('data-auto-dictate')).toBe('false');
        expect(getEmbeddedMic().querySelector('.voice-mic-auto-glyph')).toBeNull();
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 5, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());

        // Timer clears cleanly on unmount during active hold
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 6, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        mobView.unmount();
        await vi.advanceTimersByTimeAsync(500);
        expect(saveUserPrefMock).toHaveBeenCalledTimes(saveCountBeforeDisable + 1);
      } finally {
        vi.useRealTimers();
      }

      // 2. Desktop: contextmenu right-click on desktop mic toggles ON/OFF and prevents native menu
      __resetPrefCacheForTests();
      saveUserPrefMock.mockClear();
      voiceOverlayMock.startListening?.mockClear();
      voiceOverlayMock.stopListening?.mockClear();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      getUserPrefMock.mockResolvedValue(false);
      const deskView = render(
        <SessionControls ws={makeWs() as any} serverId="srv-mic-toggle-desk" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const deskMic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
      expect(deskMic.getAttribute('data-auto-dictate')).toBe('false');
      expect(deskMic.querySelector('.voice-mic-auto-glyph')).toBeNull();

      const rightClick1 = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      fireEvent(deskMic, rightClick1);
      expect(rightClick1.defaultPrevented).toBe(true);
      expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, true);
      expect(deskMic.getAttribute('data-auto-dictate')).toBe('true');
      expect(deskMic.querySelector('.voice-mic-auto-glyph[data-voice-auto="true"]')).toBeTruthy();

      const rightClick2 = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      fireEvent(deskMic, rightClick2);
      expect(rightClick2.defaultPrevented).toBe(true);
      expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, false);
      expect(deskMic.getAttribute('data-auto-dictate')).toBe('false');
      deskView.unmount();
    });

    it('keeps inline auto-dictate active across primed touch tap, deferred timer, no-op WKWebView input event, and trailing click, while manual edits stop inline voice', async () => {
      const dispatchTouchPointer = (el: Element, type: string, clientX: number, clientY: number, pointerId: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(ev, { clientX, clientY, pointerId, pointerType: 'touch', isPrimary: true, button: 0 });
        fireEvent(el, ev);
      };
      const VoiceInputMock = await import('../../src/components/VoiceInput.js');
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      getUserPrefMock.mockImplementation(async (key: unknown) => (
        key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? true : null
      ));
      const view = render(
        <SessionControls ws={makeWs() as any} serverId="srv-wkwebview-inline-race" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const input = screen.getByRole('textbox') as HTMLDivElement;
      vi.mocked(VoiceInputMock.primeVoiceGesture).mockClear();
      vi.mocked(VoiceInputMock.cancelVoiceGesturePrime).mockClear();
      voiceOverlayMock.startListening?.mockClear();
      voiceOverlayMock.stopListening?.mockClear();

      vi.useFakeTimers();
      try {
        // 1. Touch tap on unfocused composer: pointerdown primes with deferAudioPause:true,
        // pointerup focuses composer + activates inline auto-dictation cleanly.
        dispatchTouchPointer(input, 'pointerdown', 20, 20, 301);
        expect(VoiceInputMock.primeVoiceGesture).toHaveBeenCalledWith(expect.objectContaining({ deferAudioPause: true }));
        dispatchTouchPointer(input, 'pointerup', 20, 20, 301);

        expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
        expect(document.querySelector('.btn-voice-inline-active')).toBeTruthy();

        // 2. Advancing past setTimeout(0) deferred prime cancel must NOT fire cancelVoiceGesturePrime
        // or stop inline voice after WKWebView focus / keyboard stall.
        await vi.advanceTimersByTimeAsync(50);
        expect(VoiceInputMock.cancelVoiceGesturePrime).not.toHaveBeenCalled();
        expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
        expect(document.querySelector('.btn-voice-inline-active')).toBeTruthy();

        // 3. No-op WKWebView input event and trailing synthetic click must NOT interrupt inline voice.
        fireEvent.input(input);
        fireEvent.click(input, { button: 0, clientX: 20, clientY: 20 });
        expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
        expect(document.querySelector('.btn-voice-inline-active')).toBeTruthy();

        // Partial transcript + another benign no-op input still preserves active inline voice.
        act(() => {
          voiceOverlayMock.onResult?.('dictated words', false);
        });
        fireEvent.input(input);
        expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
        expect(document.querySelector('.btn-voice-inline-active')).toBeTruthy();

        // 4. Genuine manual typing changes composer text and MUST stop inline voice immediately.
        input.textContent = 'dictated words + manual edit';
        fireEvent.input(input);
        expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: true });
        expect(document.querySelector('.btn-voice-inline-active')).toBeNull();
      } finally {
        vi.useRealTimers();
        view.unmount();
      }
    });
  });

  describe('mobile composer paste button', () => {
    it('renders icon-only paste button immediately to the right of the embedded mic on mobile and hides it on desktop', () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      const mobView = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-mob-paste-pos"
          activeSession={makeTransportSession({ name: 'mob-paste-pos' })}
          quickData={makeQuickData() as any}
        />,
      );
      const trailing = mobView.container.querySelector('.controls-composer-trailing-actions')!;
      expect(trailing).toBeTruthy();
      const children = Array.from(trailing.children) as HTMLElement[];
      const micIdx = children.findIndex((el) => el.classList.contains('btn-voice-embedded'));
      const pasteIdx = children.findIndex((el) => el.dataset.testid === 'composer-paste-btn');
      const attachIdx = children.findIndex((el) => el.querySelector('.btn-attachment-embedded') || el.classList.contains('btn-attachment-embedded'));
      expect(micIdx).toBe(0);
      expect(pasteIdx).toBe(micIdx + 1);
      expect(attachIdx).toBe(pasteIdx + 1);
      expect(children.findIndex((el) => el.classList.contains('btn-send-embedded-compact'))).toBe(-1);

      // Typing text inserts Send at the rightmost slot ([mic] -> [paste] -> [attachment] -> [send])
      const mobInput = screen.getByRole('textbox') as HTMLDivElement;
      mobInput.textContent = 'hello';
      fireEvent.input(mobInput);
      const childrenWithText = Array.from(trailing.children) as HTMLElement[];
      const sendIdx = childrenWithText.findIndex((el) => el.classList.contains('btn-send-embedded-compact'));
      expect(sendIdx).toBe(attachIdx + 1);

      const pasteBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
      expect(pasteBtn.classList.contains('btn-paste-embedded')).toBe(true);
      expect(pasteBtn.textContent?.trim()).toBe('');
      expect(pasteBtn.querySelector('svg')).toBeTruthy();
      expect(pasteBtn.getAttribute('aria-label')).toBe('paste');
      expect(pasteBtn.getAttribute('title')).toBe('paste');
      expect(pasteBtn.disabled).toBe(false);

      // Disabled when no session is selected / inputDisabled
      mobView.rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-mob-paste-pos"
          activeSession={null}
          quickData={makeQuickData() as any}
        />,
      );
      expect((screen.getByTestId('composer-paste-btn') as HTMLButtonElement).disabled).toBe(true);
      mobView.unmount();

      // Desktop layout omits mobile paste button completely
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      const deskView = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-desk-no-paste"
          activeSession={makeTransportSession({ name: 'desk-no-paste' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-paste-btn')).toBeNull();
      deskView.unmount();
    });

    it('keeps composer focus on pointerDown, inserts clipboard text (including long-text fallback), uploads clipboard image blobs, and handles empty/denied clipboard gracefully', async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      const prevClipboard = navigator.clipboard;
      const readTextMock = vi.fn<() => Promise<string>>();
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { readText: readTextMock },
      });

      try {
        const ws = makeWs();
        render(
          <SessionControls
            ws={ws as any}
            serverId="srv-mob-paste-op"
            activeSession={makeTransportSession({ name: 'mob-paste-op' })}
            quickData={makeQuickData() as any}
          />,
        );
        const input = screen.getByRole('textbox') as HTMLDivElement;
        const pasteBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;

        // Primary pointerDown cancels default to preserve mobile keyboard focus
        const pointerDownEventName = 'onpointerdown' in pasteBtn ? 'pointerdown' : 'PointerDown';
        const pd = new MouseEvent(pointerDownEventName, { bubbles: true, cancelable: true, button: 0 });
        fireEvent(pasteBtn, pd);
        expect(pd.defaultPrevented).toBe(true);

        // 1. Plain text paste via navigator.clipboard.readText() (unfocused -> manual insert fallback; focused -> execCommand)
        readTextMock.mockResolvedValueOnce('hello pasted');
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        expect(readTextMock).toHaveBeenCalledTimes(1);
        expect(input.textContent).toBe('hello pasted');

        input.focus();
        execCommandMock.mockClear();
        readTextMock.mockResolvedValueOnce(' world');
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        expect(execCommandMock).toHaveBeenCalledWith('insertText', false, ' world');
        expect(input.textContent).toBe('hello pasted world');

        // 2. Empty clipboard shows warning and preserves existing text
        readTextMock.mockResolvedValueOnce('');
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        expect(await screen.findByText('paste_empty')).toBeTruthy();
        expect(input.textContent).toBe('hello pasted world');

        // 3. Permission denied / unavailable shows warning and preserves existing text
        readTextMock.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        expect(await screen.findByText('paste_unavailable')).toBeTruthy();
        expect(input.textContent).toBe('hello pasted world');

        // 4. Missing navigator.clipboard shows warning cleanly
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        expect(await screen.findByText('paste_unavailable')).toBeTruthy();
        expect(input.textContent).toBe('hello pasted world');

        // 5. Clipboard image blob via navigator.clipboard.read() uploads attachment cleanly
        uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/clip.png' } });
        const imgBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
        const readMock = vi.fn(async () => [{
          types: ['image/png'],
          getType: vi.fn(async () => imgBlob),
        }]);
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { read: readMock, readText: readTextMock },
        });
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        await waitFor(() => {
          expect(uploadFileMock).toHaveBeenCalledTimes(1);
        });

        // 6. Long text (> INLINE_PASTE_TEXT_CHAR_LIMIT) converts to pasted-text file upload
        uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/long.txt' } });
        const huge = 'x'.repeat(20_500);
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(async () => huge) },
        });
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        await waitFor(() => {
          expect(uploadFileMock).toHaveBeenCalledTimes(2);
        });
      } finally {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard });
      }
    });

    it('ignores old clipboard read completion after switching composer target, round-tripping A -> B -> A, switching account/server, or unmounting', async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      const prevClipboard = navigator.clipboard;
      const deferred = <T,>() => {
        let resolve!: (val: T) => void;
        let reject!: (err: unknown) => void;
        const promise = new Promise<T>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      };

      try {
        setFileRelayUser('user-a');

        // 1. Cross-session switch A -> B while readText() and error readText() are pending
        const d1 = deferred<string>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(() => d1.promise) },
        });
        const view = render(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-A' })}
            quickData={makeQuickData() as any}
          />,
        );
        fireEvent.click(screen.getByTestId('composer-paste-btn'));

        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-B' })}
            quickData={makeQuickData() as any}
          />,
        );
        const inputB = screen.getByRole('textbox') as HTMLDivElement;
        inputB.textContent = 'new draft';
        fireEvent.input(inputB);

        await act(async () => {
          d1.resolve('old clipboard');
          await d1.promise;
        });
        expect(inputB.textContent).toBe('new draft');

        // Error from previous session read must also not warn in switched session
        const dErr = deferred<string>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(() => dErr.promise) },
        });
        fireEvent.click(screen.getByTestId('composer-paste-btn'));
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-C' })}
            quickData={makeQuickData() as any}
          />,
        );
        await act(async () => {
          dErr.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
          await dErr.promise.catch(() => {});
        });
        expect(screen.queryByText('paste_unavailable')).toBeNull();

        // 2. Round-trip A -> B -> A must still discard stale read via scope epoch
        const dRound = deferred<string>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(() => dRound.promise) },
        });
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-R1' })}
            quickData={makeQuickData() as any}
          />,
        );
        const inputR1 = screen.getByRole('textbox') as HTMLDivElement;
        inputR1.textContent = 'draft R1';
        fireEvent.input(inputR1);
        fireEvent.click(screen.getByTestId('composer-paste-btn'));
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-R2' })}
            quickData={makeQuickData() as any}
          />,
        );
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-R1' })}
            quickData={makeQuickData() as any}
          />,
        );
        await act(async () => {
          dRound.resolve('stale round-trip text');
          await dRound.promise;
        });
        expect((screen.getByRole('textbox') as HTMLDivElement).textContent).toBe('draft R1');

        // 3. Deferred clipboard file/image read across server/subSession switch must not upload
        const dFile = deferred<Array<{ types: string[]; getType: () => Promise<Blob> }>>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { read: vi.fn(() => dFile.promise), readText: vi.fn(async () => '') },
        });
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            subSessionId="sub-1"
            activeSession={makeTransportSession({ name: 'sess-sub' })}
            quickData={makeQuickData() as any}
          />,
        );
        fireEvent.click(screen.getByTestId('composer-paste-btn'));
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-2"
            subSessionId="sub-2"
            activeSession={makeTransportSession({ name: 'sess-sub' })}
            quickData={makeQuickData() as any}
          />,
        );
        await act(async () => {
          dFile.resolve([{
            types: ['image/png'],
            getType: async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
          }]);
          await dFile.promise;
        });
        expect(uploadFileMock).not.toHaveBeenCalled();

        // 4. Account switch without session change drops pending readText()
        const inputAcct = screen.getByRole('textbox') as HTMLDivElement;
        inputAcct.textContent = 'acct draft';
        fireEvent.input(inputAcct);
        const dAcct = deferred<string>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(() => dAcct.promise) },
        });
        fireEvent.click(screen.getByTestId('composer-paste-btn'));
        setFileRelayUser('user-b');
        await act(async () => {
          dAcct.resolve('user-a secret');
          await dAcct.promise;
        });
        expect((screen.getByRole('textbox') as HTMLDivElement).textContent).toBe('acct draft');

        // 5. Long-text upload completion after switching session suppresses warning/focus on new target
        const dLongUpload = deferred<{ attachment: { daemonPath: string } }>();
        uploadFileMock.mockImplementationOnce(() => dLongUpload.promise);
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(async () => 'z'.repeat(20_500)) },
        });
        await act(async () => {
          fireEvent.click(screen.getByTestId('composer-paste-btn'));
        });
        await waitFor(() => {
          expect(uploadFileMock).toHaveBeenCalledTimes(1);
        });
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-3"
            activeSession={makeTransportSession({ name: 'sess-C' })}
            quickData={makeQuickData() as any}
          />,
        );
        const focusSpy = vi.spyOn(screen.getByRole('textbox'), 'focus');
        await act(async () => {
          dLongUpload.resolve({ attachment: { daemonPath: '/tmp/late-long.txt' } });
          await dLongUpload.promise;
        });
        expect(screen.queryByText(/long_text_attached/)).toBeNull();
        expect(focusSpy).not.toHaveBeenCalled();
        focusSpy.mockRestore();

        // 6. Unmount while clipboard.read() returning image blob is pending must not upload
        uploadFileMock.mockClear();
        const dUnmountFile = deferred<Array<{ types: string[]; getType: () => Promise<Blob> }>>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { read: vi.fn(() => dUnmountFile.promise), readText: vi.fn(async () => '') },
        });
        fireEvent.click(screen.getByTestId('composer-paste-btn'));
        view.unmount();
        await act(async () => {
          dUnmountFile.resolve([{
            types: ['image/png'],
            getType: async () => new Blob([new Uint8Array([4, 5, 6])], { type: 'image/png' }),
          }]);
          await dUnmountFile.promise;
        });
        expect(uploadFileMock).not.toHaveBeenCalled();
      } finally {
        setFileRelayUser(null);
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard });
      }
    });

    it('defines session.paste, session.paste_empty, and session.paste_unavailable across all 7 locales', () => {
      const webRoot = resolve(process.cwd().endsWith('/web') ? process.cwd() : resolve(process.cwd(), 'web'));
      for (const locale of SUPPORTED_LOCALES) {
        const messages = JSON.parse(readFileSync(resolve(webRoot, `src/i18n/locales/${locale}.json`), 'utf8')) as {
          session?: Record<string, unknown>;
        };
        expect(typeof messages.session?.paste, `${locale} session.paste`).toBe('string');
        expect((messages.session?.paste as string).trim().length, `${locale} session.paste`).toBeGreaterThan(0);
        expect(typeof messages.session?.paste_empty, `${locale} session.paste_empty`).toBe('string');
        expect((messages.session?.paste_empty as string).trim().length, `${locale} session.paste_empty`).toBeGreaterThan(0);
        expect(typeof messages.session?.paste_unavailable, `${locale} session.paste_unavailable`).toBe('string');
        expect((messages.session?.paste_unavailable as string).trim().length, `${locale} session.paste_unavailable`).toBeGreaterThan(0);
      }
    });
  });

  describe('macOS Ctrl+A and Ctrl+E line-edge navigation', () => {
    const mockPlatform = (platform: string, userAgent: string) => {
      Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: undefined });
      Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
    };

    const setDomCaret = (node: Node, offset: number) => {
      const sel = window.getSelection()!;
      const range = document.createRange();
      range.setStart(node, offset);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    };

    it('moves caret to line start/end on Ctrl+A / Ctrl+E for single-line, multiline, <div> blocks, inline chips, and empty input on macOS', () => {
      const prevPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
      const prevUa = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
      const prevUaData = Object.getOwnPropertyDescriptor(navigator, 'userAgentData');
      try {
        mockPlatform('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
        render(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-mac"
            activeSession={makeTransportSession({ name: 'sess-mac' })}
            quickData={makeQuickData() as any}
          />,
        );
        const input = screen.getByRole('textbox') as HTMLDivElement;

        // 0. Empty composer does not throw on Ctrl+A / Ctrl+E.
        input.textContent = '';
        setDomCaret(input, 0);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true });
        fireEvent.keyDown(input, { key: 'e', code: 'KeyE', ctrlKey: true });

        // 1. Single-line plain text.
        input.textContent = 'hello world';
        const singleText = input.firstChild as Text;
        setDomCaret(singleText, 7);
        const evA = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true });
        input.dispatchEvent(evA);
        expect(evA.defaultPrevented).toBe(true);
        const sel = window.getSelection()!;
        expect(sel.isCollapsed).toBe(true);
        expect(sel.focusNode).toBe(singleText);
        expect(sel.focusOffset).toBe(0);

        const evE = new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true });
        input.dispatchEvent(evE);
        expect(evE.defaultPrevented).toBe(true);
        expect(sel.isCollapsed).toBe(true);
        expect(sel.focusNode).toBe(singleText);
        expect(sel.focusOffset).toBe(11);

        // 2. Plain text with \n lines: Ctrl+A stays at start of line 2 (offset 6), Ctrl+E moves to end of line 1 (offset 5).
        input.textContent = 'line1\nline2';
        const multiText = input.firstChild as Text;
        setDomCaret(multiText, 9);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true });
        expect(sel.focusNode).toBe(multiText);
        expect(sel.focusOffset).toBe(6);

        setDomCaret(multiText, 2);
        fireEvent.keyDown(input, { key: 'e', code: 'KeyE', ctrlKey: true });
        expect(sel.focusNode).toBe(multiText);
        expect(sel.focusOffset).toBe(5);

        // 3. ContentEditable <div> blocks: <div>line1</div><div>line2</div>
        input.innerHTML = '';
        const div1 = document.createElement('div');
        div1.textContent = 'line1';
        const div2 = document.createElement('div');
        div2.textContent = 'line2';
        input.appendChild(div1);
        input.appendChild(div2);
        const div2Text = div2.firstChild as Text;
        setDomCaret(div2Text, 3);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true });
        expect(sel.focusNode).toBe(div2Text);
        expect(sel.focusOffset).toBe(0);

        fireEvent.keyDown(input, { key: 'e', code: 'KeyE', ctrlKey: true });
        expect(sel.focusNode).toBe(div2Text);
        expect(sel.focusOffset).toBe(5);

        // 4. Inline chip span + trailing text.
        input.innerHTML = '';
        const chip = document.createElement('span');
        chip.textContent = '@alice ';
        const tail = document.createTextNode('hello');
        input.appendChild(chip);
        input.appendChild(tail);
        setDomCaret(tail, 3);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true });
        expect(sel.focusNode).toBe(chip.firstChild);
        expect(sel.focusOffset).toBe(0);
      } finally {
        if (prevPlatform) Object.defineProperty(navigator, 'platform', prevPlatform);
        if (prevUa) Object.defineProperty(navigator, 'userAgent', prevUa);
        if (prevUaData) Object.defineProperty(navigator, 'userAgentData', prevUaData);
      }
    });

    it('extends selection on Shift+Ctrl+A / Shift+Ctrl+E and ignores non-macOS, defaultPrevented, and IME events', () => {
      const prevPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
      const prevUa = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
      const prevUaData = Object.getOwnPropertyDescriptor(navigator, 'userAgentData');
      try {
        mockPlatform('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
        render(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-mac-ext"
            activeSession={makeTransportSession({ name: 'sess-mac-ext' })}
            quickData={makeQuickData() as any}
          />,
        );
        const input = screen.getByRole('textbox') as HTMLDivElement;
        input.textContent = 'alpha\nbeta';
        const textNode = input.firstChild as Text;
        const sel = window.getSelection()!;

        // Ctrl+Shift+A from middle of second line (offset 8 -> 'be|ta') extends selection backward to 'alpha\n|beta' (offset 6).
        setDomCaret(textNode, 8);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true, shiftKey: true });
        expect(sel.anchorNode).toBe(textNode);
        expect(sel.anchorOffset).toBe(8);
        expect(sel.focusNode).toBe(textNode);
        expect(sel.focusOffset).toBe(6);

        // Ctrl+Shift+E from offset 2 extends forward to end of line 1 (offset 5).
        setDomCaret(textNode, 2);
        fireEvent.keyDown(input, { key: 'e', code: 'KeyE', ctrlKey: true, shiftKey: true });
        expect(sel.anchorNode).toBe(textNode);
        expect(sel.anchorOffset).toBe(2);
        expect(sel.focusNode).toBe(textNode);
        expect(sel.focusOffset).toBe(5);

        // Pre-prevented event (e.g. user still bound Ctrl+A shortcut in Shortcuts settings) must NOT be hijacked.
        setDomCaret(textNode, 4);
        const prePrevented = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true });
        prePrevented.preventDefault();
        input.dispatchEvent(prePrevented);
        expect(sel.focusOffset).toBe(4);

        // IME composing key event must NOT move caret.
        setDomCaret(textNode, 4);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true, isComposing: true });
        expect(sel.focusOffset).toBe(4);

        // Non-macOS platform must NOT intercept Ctrl+A.
        mockPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
        setDomCaret(textNode, 4);
        const winEv = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true });
        input.dispatchEvent(winEv);
        expect(winEv.defaultPrevented).toBe(false);
        expect(sel.focusOffset).toBe(4);
      } finally {
        if (prevPlatform) Object.defineProperty(navigator, 'platform', prevPlatform);
        if (prevUa) Object.defineProperty(navigator, 'userAgent', prevUa);
        if (prevUaData) Object.defineProperty(navigator, 'userAgentData', prevUaData);
      }
    });
  });

  describe('shell terminal shortcut paste button', () => {
    it('renders terminal-paste-btn in .shortcuts on desktop and mobile for shell/script, sends clipboard text via ws.sendInput, warns on empty/unavailable, disables when read-only, and hides for non-shell', async () => {
      const prevClipboard = navigator.clipboard;
      const readTextMock = vi.fn<() => Promise<string>>();
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { readText: readTextMock },
      });

      try {
        for (const width of [1280, 390]) {
          Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
          const ws = makeWs();
          const { unmount } = render(
            <SessionControls
              ws={ws as any}
              serverId={`srv-sh-${width}`}
              activeSession={makeSession({ name: `deck_sub_sh_${width}`, agentType: 'shell' })}
              quickData={makeQuickData() as any}
            />,
          );
          const pasteBtn = screen.getByTestId('terminal-paste-btn') as HTMLButtonElement;
          expect(pasteBtn.closest('.shortcuts')).toBeTruthy();
          expect(pasteBtn.disabled).toBe(false);

          // Primary pointerDown preserves terminal focus
          const pointerDownEventName = 'onpointerdown' in pasteBtn ? 'pointerdown' : 'PointerDown';
          const pd = new MouseEvent(pointerDownEventName, { bubbles: true, cancelable: true, button: 0 });
          fireEvent(pasteBtn, pd);
          expect(pd.defaultPrevented).toBe(true);

          readTextMock.mockResolvedValueOnce('echo from shortcut\n');
          await act(async () => {
            fireEvent.click(pasteBtn);
          });
          expect(ws.sendInput).toHaveBeenCalledWith(`deck_sub_sh_${width}`, 'echo from shortcut\n');

          // Empty clipboard shows localized warning without sending input
          readTextMock.mockResolvedValueOnce('');
          await act(async () => {
            fireEvent.click(pasteBtn);
          });
          expect(await screen.findByText('paste_empty')).toBeTruthy();

          // Unavailable clipboard shows warning without sending input
          readTextMock.mockRejectedValueOnce(new Error('denied'));
          await act(async () => {
            fireEvent.click(pasteBtn);
          });
          expect(await screen.findByText('paste_unavailable')).toBeTruthy();
          expect(ws.sendInput).toHaveBeenCalledTimes(1);
          unmount();
        }

        // Also renders for 'script' sessions and disables for read-only shared shell views
        const wsRo = makeWs();
        const { unmount: unmountRo } = render(
          <SessionControls
            ws={wsRo as any}
            serverId="srv-sh-ro"
            activeSession={makeSession({
              name: 'deck_sub_script_ro',
              agentType: 'script',
              sharedState: {
                outgoing: false,
                status: 'active',
                effectiveRole: 'viewer',
                targetKind: 'session',
              } as any,
            })}
            quickData={makeQuickData() as any}
          />,
        );
        const roPasteBtn = screen.getByTestId('terminal-paste-btn') as HTMLButtonElement;
        expect(roPasteBtn.disabled).toBe(true);
        await act(async () => {
          fireEvent.click(roPasteBtn);
        });
        expect(wsRo.sendInput).not.toHaveBeenCalled();
        unmountRo();

        // Non-shell sessions do NOT render terminal-paste-btn
        const wsCc = makeWs();
        const { unmount: unmountCc } = render(
          <SessionControls
            ws={wsCc as any}
            serverId="srv-cc"
            activeSession={makeSession({ name: 'deck_sub_cc', agentType: 'claude-code' })}
            quickData={makeQuickData() as any}
          />,
        );
        expect(screen.queryByTestId('terminal-paste-btn')).toBeNull();
        unmountCc();
      } finally {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: DEFAULT_INNER_WIDTH });
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard });
      }
    });
  });

  describe('Shell / Script MobileComputerKeyboard and one-tap terminal paste', () => {
    it('renders shell-virtual-keyboard-btn and terminal-paste-btn only for shell/script sessions and gates read-only/disconnected state', () => {
      const ws = makeWs();
      const nonShell = render(
        <SessionControls
          ws={ws as any}
          serverId="srv-sh"
          activeSession={makeSession({ name: 'deck_sh_brain', agentType: 'claude-code' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('shell-virtual-keyboard-btn')).toBeNull();
      expect(screen.queryByTestId('terminal-paste-btn')).toBeNull();
      nonShell.unmount();

      for (const agentType of ['shell', 'script'] as const) {
        const view = render(
          <SessionControls
            ws={ws as any}
            serverId="srv-sh"
            activeSession={makeSession({ name: `deck_sh_${agentType}`, agentType })}
            quickData={makeQuickData() as any}
          />,
        );
        const kbBtn = screen.getByTestId('shell-virtual-keyboard-btn') as HTMLButtonElement;
        const pasteBtn = screen.getByTestId('terminal-paste-btn') as HTMLButtonElement;
        expect(kbBtn.disabled).toBe(false);
        expect(pasteBtn.disabled).toBe(false);

        // Read-only viewer share disables both buttons
        view.rerender(
          <SessionControls
            ws={ws as any}
            serverId="srv-sh"
            activeSession={makeSession({
              name: `deck_sh_${agentType}`,
              agentType,
              sharedState: { status: 'active', effectiveRole: 'viewer', targetKind: 'session', outgoing: false } as any,
            })}
            quickData={makeQuickData() as any}
          />,
        );
        expect((screen.getByTestId('shell-virtual-keyboard-btn') as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByTestId('terminal-paste-btn') as HTMLButtonElement).disabled).toBe(true);
        view.unmount();
      }
    });

    it('opens MobileComputerKeyboard for shell sessions and routes Keys chords, swipe-up symbols, F-keys, and IME text to ws.sendInput', () => {
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          serverId="srv-sh"
          activeSession={makeSession({ name: 'deck_sh_term', agentType: 'shell' })}
          quickData={makeQuickData() as any}
        />,
      );

      const kbToggle = screen.getByTestId('shell-virtual-keyboard-btn') as HTMLButtonElement;
      expect(kbToggle.getAttribute('aria-expanded')).toBe('false');
      expect(view.container.querySelector('.shell-mobile-keyboard')).toBeNull();

      act(() => { kbToggle.click(); });
      expect(kbToggle.getAttribute('aria-expanded')).toBe('true');
      const kbRoot = view.container.querySelector('.shell-mobile-keyboard.remote-desktop-mobile-keyboard') as HTMLElement;
      expect(kbRoot).not.toBeNull();

      const keyButton = (label: string) => Array.from(
        kbRoot.querySelectorAll<HTMLButtonElement>('button'),
      ).find((button) => button.textContent === label || button.lastChild?.textContent === label)!;

      // Latch CTRL oneshot and tap 'c' -> Ctrl+C (\x03), then tap 'd' -> plain 'd'
      act(() => { keyButton('CTRL').click(); });
      expect(keyButton('CTRL').getAttribute('data-modifier-state')).toBe('oneshot');
      act(() => { keyButton('c').click(); });
      expect(ws.sendInput).toHaveBeenCalledWith('deck_sh_term', '\x03');
      expect(keyButton('CTRL').getAttribute('aria-pressed')).toBe('false');

      ws.sendInput.mockClear();
      act(() => { keyButton('d').click(); });
      expect(ws.sendInput).toHaveBeenCalledWith('deck_sh_term', 'd');

      // Page 0 F1 and ESC
      ws.sendInput.mockClear();
      act(() => { keyButton('F1').click(); });
      act(() => { keyButton('ESC').click(); });
      expect(ws.sendInput).toHaveBeenNthCalledWith(1, 'deck_sh_term', '\x1bOP');
      expect(ws.sendInput).toHaveBeenNthCalledWith(2, 'deck_sh_term', '\x1b');

      // Swipe up on '2' sends '@'
      const pageTwo = kbRoot.querySelectorAll('.remote-desktop-computer-keyboard-page')[1] as HTMLElement;
      const twoBtn = [...pageTwo.querySelectorAll<HTMLButtonElement>('button')]
        .find((b) => b.lastChild?.textContent === '2')!;
      ws.sendInput.mockClear();
      act(() => {
        fireEvent.pointerDown(twoBtn, { pointerId: 31, clientX: 100, clientY: 300 });
        fireEvent.pointerMove(twoBtn, { pointerId: 31, clientX: 100, clientY: 270 });
        fireEvent.pointerUp(twoBtn, { pointerId: 31, clientX: 100, clientY: 270 });
        twoBtn.click();
      });
      expect(ws.sendInput).toHaveBeenCalledWith('deck_sh_term', '@');

      // Switch to IME tab and send text + Enter + Backspace
      const imeTab = within(kbRoot).getByRole('tab', { name: 'mobile_keyboard_tab_ime' });
      act(() => { imeTab.click(); });
      const hiddenInput = kbRoot.querySelector('.remote-desktop-mobile-hidden-input') as HTMLTextAreaElement;
      expect(hiddenInput).not.toBeNull();

      ws.sendInput.mockClear();
      act(() => {
        hiddenInput.value = 'ls -la\n';
        fireEvent.input(hiddenInput);
      });
      expect(ws.sendInput).toHaveBeenNthCalledWith(1, 'deck_sh_term', 'ls -la');
      expect(ws.sendInput).toHaveBeenNthCalledWith(2, 'deck_sh_term', '\r');

      ws.sendInput.mockClear();
      act(() => {
        fireEvent.keyDown(hiddenInput, { key: 'Backspace', keyCode: 8 });
        fireEvent.keyDown(hiddenInput, { key: 'Enter', keyCode: 13 });
        fireEvent.keyDown(hiddenInput, { key: 'Delete', keyCode: 46 });
      });
      expect(ws.sendInput).toHaveBeenNthCalledWith(1, 'deck_sh_term', '\x7f');
      expect(ws.sendInput).toHaveBeenNthCalledWith(2, 'deck_sh_term', '\r');
      expect(ws.sendInput).toHaveBeenNthCalledWith(3, 'deck_sh_term', '\x1b[3~');

      // IME editing keys never accidentally apply held computer-keyboard modifiers (CTRL latched -> Backspace still \x7f)
      const keysTab = within(kbRoot).getByRole('tab', { name: 'mobile_keyboard_tab_keys' });
      act(() => { keysTab.click(); });
      act(() => { keyButton('CTRL').click(); });
      expect(keyButton('CTRL').getAttribute('data-modifier-state')).toBe('oneshot');
      act(() => { imeTab.click(); });
      const hiddenInputAfterCtrl = kbRoot.querySelector('.remote-desktop-mobile-hidden-input') as HTMLTextAreaElement;
      ws.sendInput.mockClear();
      act(() => {
        fireEvent.keyDown(hiddenInputAfterCtrl, { key: 'Backspace', keyCode: 8 });
      });
      expect(ws.sendInput).toHaveBeenCalledWith('deck_sh_term', '\x7f');

      // Close button dismisses keyboard
      const closeBtn = within(kbRoot).getByRole('button', { name: 'close_mobile_keyboard' });
      act(() => { closeBtn.click(); });
      expect(view.container.querySelector('.shell-mobile-keyboard')).toBeNull();
      expect(kbToggle.getAttribute('aria-expanded')).toBe('false');
      view.unmount();
    });

    it('routes web clipboard fallback via terminal-paste-btn to ws.sendInput and rejects empty/file clipboard cleanly', async () => {
      const ws = makeWs();
      const onAfterAction = vi.fn();
      let clipMode: 'text' | 'empty' | 'file' = 'text';
      const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          read: vi.fn(async () => {
            if (clipMode === 'empty') return [];
            if (clipMode === 'file') {
              return [{
                types: ['image/png'],
                getType: async () => new Blob(['png'], { type: 'image/png' }),
              }];
            }
            return [{
              types: ['text/plain'],
              getType: async () => ({
                type: 'text/plain',
                size: 12,
                text: async () => 'echo pasted\n',
              }),
            }];
          }),
          readText: vi.fn(async () => (clipMode === 'text' ? 'echo pasted\n' : '')),
        },
      });
      try {
        const view = render(
          <SessionControls
            ws={ws as any}
            serverId="srv-sh-paste"
            activeSession={makeSession({ name: 'deck_sh_paste', agentType: 'shell' })}
            quickData={makeQuickData() as any}
            onAfterAction={onAfterAction}
          />,
        );
        const pasteBtn = screen.getByTestId('terminal-paste-btn') as HTMLButtonElement;

        await act(async () => {
          pasteBtn.click();
        });
        await waitFor(() => expect(ws.sendInput).toHaveBeenCalledWith('deck_sh_paste', 'echo pasted\n'));
        expect(onAfterAction).toHaveBeenCalledTimes(1);

        // Non-text file clipboard shows warning and does not write to PTY
        clipMode = 'file';
        ws.sendInput.mockClear();
        await act(async () => {
          pasteBtn.click();
        });
        await waitFor(() => expect(screen.getByText('paste_text_only')).toBeTruthy());
        expect(ws.sendInput).not.toHaveBeenCalled();

        // Empty clipboard shows empty warning
        clipMode = 'empty';
        await act(async () => {
          pasteBtn.click();
        });
        await waitFor(() => expect(screen.getByText('paste_empty')).toBeTruthy());
        view.unmount();
      } finally {
        if (prevClipboard) Object.defineProperty(navigator, 'clipboard', prevClipboard);
        else delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
    });
  });

  describe('Mounted skill composer integration', () => {
    it('clears pending combo confirmation across cross-server same-named session and sub-session switches while isolating skill drafts', async () => {
      listAgentSkillsMock.mockResolvedValue([
        { name: 'review', description: 'Review skill', source: 'team/review', layer: 'project' },
      ]);
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          serverId="srv-a"
          activeSession={makeTransportSession({ name: 'my-session', agentType: 'qwen', role: 'brain' })}
          sessions={[]}
          subSessions={[
            { sessionName: 'deck_sub_w1', type: 'codex-sdk', label: 'Worker', state: 'idle', parentSession: 'my-session' },
          ]}
          quickData={makeQuickData() as any}
        />,
      );
      await flushAsync();

      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();

      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = 'run combo';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
      fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));
      expect(screen.getByText('combo_send_confirm_title')).toBeDefined();

      // Switch in-place to SAME session name on DIFFERENT server -> confirmation dialog and ref must clear immediately
      view.rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-b"
          activeSession={makeTransportSession({ name: 'my-session', agentType: 'qwen', role: 'brain' })}
          sessions={[]}
          subSessions={[]}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();

      // Mount a separate skill on srv-b, start combo confirm, then switch to a sub-session -> also clears pending confirm & isolates draft
      await flushAsync();
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      input.textContent = 'combo on b';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
      fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));
      expect(screen.getByText('combo_send_confirm_title')).toBeDefined();

      view.rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-b"
          subSessionId="sub-1"
          hideWorkflowControls
          activeSession={makeTransportSession({ name: 'deck_sub_w1', agentType: 'qwen', role: 'worker' })}
          sessions={[]}
          subSessions={[]}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();

      // Switching back to srv-a my-session restores srv-a's mounted skill draft with NO stale combo confirm
      view.rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-a"
          activeSession={makeTransportSession({ name: 'my-session', agentType: 'qwen', role: 'brain' })}
          sessions={[]}
          subSessions={[]}
          quickData={makeQuickData() as any}
        />,
      );
      await waitFor(() => expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy());
      expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
      expect(gatherSendCalls(ws)).toHaveLength(0);
    });

    it('preserves mounted skill chips and storage across synchronous dual-channel send failure, keeps failed bubble, and clears after retry succeeds', async () => {
      listAgentSkillsMock.mockResolvedValue([
        { name: 'review', description: 'Review skill', source: 'team/review', layer: 'project' },
      ]);
      const ws = makeWs();
      ws.sendSessionCommandUrgent.mockImplementationOnce(() => { throw new Error('ws offline'); });
      sendSessionViaHttpMock.mockImplementationOnce(() => {
        throw Object.assign(new Error('http forbidden'), { status: 403 });
      });
      const onSend = vi.fn();
      render(
        <SessionControls
          ws={ws as any}
          serverId="srv-fail"
          activeSession={makeTransportSession({ name: 'fail-sess', agentType: 'qwen' })}
          quickData={makeQuickData() as any}
          onSend={onSend}
        />,
      );
      await flushAsync();

      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = 'audit diff';
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter' });

      // Terminal dual-channel failure emits failed bubble and preserves mounted chip & sessionStorage draft for retry!
      expect(onSend).toHaveBeenCalledWith('fail-sess', '$$(review@team/review) audit diff', expect.objectContaining({
        localFailure: 'http forbidden',
      }));
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();
      expect(sessionStorage.getItem('rcc_draft_skills_srv-fail:session:fail-sess')).toBeTruthy();

      // Retry succeeds cleanly and clears chips + draft storage
      input.textContent = 'retry audit diff';
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1);
      expect(gatherSendCalls(ws).at(-1)!.text).toBe('$$(review@team/review) retry audit diff');
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();
      expect(sessionStorage.getItem('rcc_draft_skills_srv-fail:session:fail-sess')).toBeNull();
    });

    it('merges mounted skills into composer @ delegation in both orders while keeping standalone Quick Audit isolated', async () => {
      listAgentSkillsMock.mockResolvedValue([
        { name: 'review', description: 'Review skill', source: 'team/review', layer: 'project' },
      ]);
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          serverId="srv-del"
          activeSession={makeTransportSession({ name: 'deck_proj_brain', role: 'brain' })}
          subSessions={[
            { sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' },
          ]}
          quickData={makeQuickData() as any}
        />,
      );
      await flushAsync();

      // Order 1: Mount skill FIRST, then pick @ delegate agent
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = '@';
      fireEvent.input(input);
      fireEvent.click(screen.getByText('agents'));
      fireEvent.click(screen.getByText('Reviewer'));

      input.textContent = 'check auth';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /^send$/i }));

      let sent = gatherSendCalls(ws).at(-1)!;
      expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_reviewer');
      expect(sent.text).toContain('$$(review@team/review) check auth');
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();

      // Order 2: Pick @ delegate agent FIRST, then mount skill; standalone Quick Audit must remain isolated and keep mounted skill intact
      input.textContent = '@';
      fireEvent.input(input);
      fireEvent.click(screen.getByText('agents'));
      fireEvent.click(screen.getByText('Reviewer'));
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();

      // Standalone Quick Audit does NOT leak or consume composer mounted skills
      fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
      fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
      fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));
      const quickAuditSent = gatherSendCalls(ws).at(-1)!;
      expect(quickAuditSent.text).not.toContain('$$(review@team/review)');
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();

      // Send composer @ delegation -> includes mounted skill and clears chip
      input.textContent = 'verify login';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /^send$/i }));
      sent = gatherSendCalls(ws).at(-1)!;
      expect(sent.text).toContain('$$(review@team/review) verify login');
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();
    });

    it('merges mounted skills once into direct Team combo and workflow sends even when a pending @ delegate target is selected', async () => {
      listAgentSkillsMock.mockResolvedValue([
        { name: 'review', description: 'Review skill', source: 'team/review', layer: 'project' },
      ]);
      getUserPrefMock.mockImplementation(async (key: unknown) => {
        if (typeof key === 'string' && key.startsWith('p2p_session_config:')) {
          return JSON.stringify({
            sessions: { deck_sub_reviewer: { enabled: true, mode: 'audit' } },
            rounds: 1,
            workflowLibrary: [{
              id: 'wf_skill',
              schemaVersion: 1,
              title: 'Skill Flow',
              nodes: [{ id: 'n1', title: 'N', nodeKind: 'llm', preset: 'discuss', permissionScope: 'analysis_only' }],
              edges: [],
              rootNodeId: 'n1',
            }],
          });
        }
        return null;
      });
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          serverId="srv-combo-del"
          activeSession={makeTransportSession({ name: 'deck_proj_brain', role: 'brain' })}
          subSessions={[
            { sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' },
          ]}
          quickData={makeQuickData() as any}
        />,
      );
      await flushAsync();

      // 1. Mount skill + select @ delegate target, then launch Team combo directly -> cancel keeps chip, confirm sends skill ONCE & clears chip/storage
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = '@';
      fireEvent.input(input);
      fireEvent.click(screen.getByText('agents'));
      fireEvent.click(screen.getByText('Reviewer'));
      input.textContent = 'check auth';
      fireEvent.input(input);

      fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
      fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));
      expect(screen.getByText('combo_send_confirm_title')).toBeDefined();
      fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
      expect(gatherSendCalls(ws)).toHaveLength(0);
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();
      expect(sessionStorage.getItem('rcc_draft_skills_srv-combo-del:session:deck_proj_brain')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
      fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));
      const confirmBtn = screen.getAllByRole('button', { name: /^send$/i }).at(-1)!;
      fireEvent.click(confirmBtn);
      const comboSent = gatherSendCalls(ws).at(-1)!;
      expect(comboSent.text).toBe('$$(review@team/review) check auth');
      expect(comboSent.text.match(/\$\$\(review@team\/review\)/g)).toHaveLength(1);
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();
      expect(sessionStorage.getItem('rcc_draft_skills_srv-combo-del:session:deck_proj_brain')).toBeNull();
    });
  });

});
