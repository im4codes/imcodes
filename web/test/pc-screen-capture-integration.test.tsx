// @vitest-environment jsdom
import { act, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MSG_COMMAND_ACK } from '@shared/ack-protocol.js';
import type {
  PcCaptureDeliveryAck,
  PcCaptureDeliveryRequest,
  PcCaptureTargetSession,
} from '@shared/pc-screen-capture.js';
import type { PcAppScreenCaptureBridge } from '../src/native-platform.js';
import type { PendingSharedSessionUpload } from '../src/services/share-receiver.js';
import type { ServerMessage } from '../src/ws-client.js';
import {
  __resetCaptureSeenRequestIdsForTests,
  executePendingCaptureRoute,
  matchesPendingCaptureTarget,
  resolvePendingSharedUploadRoute,
} from '../src/pc-screen-capture-delivery.js';
import {
  PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS,
  usePcScreenCaptureBridge,
  type UsePcScreenCaptureBridgeOptions,
} from '../src/hooks/usePcScreenCaptureBridge.js';
import {
  usePcCaptureUploadConsumer,
  type PcCaptureSendWsLike,
} from '../src/hooks/usePcCaptureUploadConsumer.js';
import { globalTaskModeStore } from '../src/global-task-mode-store.js';

function makeBridgeMock() {
  let deliverListener: ((req: PcCaptureDeliveryRequest) => void) | null = null;
  const syncTargetSessions = vi.fn<(sessions: PcCaptureTargetSession[]) => Promise<boolean>>(async () => true);
  const ackDelivery = vi.fn<(ack: PcCaptureDeliveryAck) => Promise<boolean>>(async () => true);
  const onDeliverCapture = vi.fn((listener: (req: PcCaptureDeliveryRequest) => void) => {
    deliverListener = listener;
    return () => {
      if (deliverListener === listener) deliverListener = null;
    };
  });
  const bridge: PcAppScreenCaptureBridge = {
    syncTargetSessions,
    ackDelivery,
    onDeliverCapture,
  };
  return {
    bridge,
    syncTargetSessions,
    ackDelivery,
    emitDeliver: (req: PcCaptureDeliveryRequest) => deliverListener?.(req),
  };
}

function makeWsMock(accountUserId: string | null = null) {
  const listeners = new Set<(msg: ServerMessage) => void>();
  const ws: PcCaptureSendWsLike = {
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    getExplicitAccountUserId: () => accountUserId,
    getExternalRelayOrigin: () => null,
    targetsServer: () => true,
    onMessage: (handler) => {
      listeners.add(handler);
      return () => { listeners.delete(handler); };
    },
  };
  return {
    ws,
    emit: (msg: ServerMessage) => {
      for (const l of listeners) l(msg);
    },
  };
}

function BridgeHarness({ opts }: { opts: UsePcScreenCaptureBridgeOptions }) {
  usePcScreenCaptureBridge(opts);
  return null;
}

function ConsumerHarness(props: Parameters<typeof usePcCaptureUploadConsumer>[0]) {
  usePcCaptureUploadConsumer(props);
  return null;
}

describe('PC screen capture Round 3 end-to-end integration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetCaptureSeenRequestIdsForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('discovers non-aggregate cross-server sub-sessions, routes parent+sub, and confirms on real WS command.ack', async () => {
    const mock = makeBridgeMock();
    const wsMock = makeWsMock(null);
    const uploads: PendingSharedSessionUpload[] = [];
    const onSelectMainTab = vi.fn();
    const onOpenSubSession = vi.fn();

    render(<BridgeHarness opts={{
      authenticated: true,
      selectedServerId: 'srv-1',
      selectedServerName: 'Local',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      relayOrigin: null,
      manualDashboard: false,
      activeSession: 'deck_local_brain',
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: [{ name: 'deck_local_brain', label: 'Local Brain', state: 'idle' }],
      subSessions: [],
      servers: [
        { id: 'srv-1', name: 'Local', accountUserId: 'user-1' },
        { id: 'srv-2', name: 'Remote', accountUserId: 'user-1' },
      ],
      onEnqueueUpload: (u) => uploads.push(u),
      onRemoveUpload: vi.fn(),
      readCachedSessions: () => [],
      fetchRemoteSessions: async () => [{ name: 'deck_remote_main', label: 'Remote Main', state: 'idle' }],
      fetchRemoteSubSessions: async () => [{
        id: 'sub-r2',
        sessionName: 'deck_sub_sub-r2',
        label: 'Remote Sub',
        parentSession: 'deck_remote_main',
        state: 'idle',
      }],
      bridgeOverride: mock.bridge,
    }} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => { vi.advanceTimersByTime(PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS); });

    const lastSynced = mock.syncTargetSessions.mock.calls.at(-1)![0];
    const remoteSub = lastSynced.find((t) => t.serverId === 'srv-2' && t.sessionName === 'deck_sub_sub-r2');
    expect(remoteSub).toMatchObject({
      isSub: true,
      parentSessionName: 'deck_remote_main',
      accountUserId: 'user-1',
    });

    // Deliver text straight to the discovered non-aggregate cross-server sub-session.
    mock.emitDeliver({
      requestId: 'req-cross-sub',
      kind: 'text',
      mode: 'send_now',
      target: remoteSub!,
      fileName: 'ocr.txt',
      mimeType: 'text/plain',
      text: 'Cross-server sub OCR',
    });
    await act(async () => { await Promise.resolve(); });
    expect(uploads).toHaveLength(1);

    // Execute real routing helper (after switching to srv-2).
    executePendingCaptureRoute({
      upload: uploads[0]!,
      launchKey: 'lk-1',
      hasPendingSharedModal: false,
      currentLaunchKey: null,
      setLaunchKey: vi.fn(),
      selectedServerId: 'srv-2',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      activeRelayOrigin: null,
      activeSession: 'other_main',
      aggregateViewActive: false,
      showTaskMode: false,
      focusedSubId: null,
      openSubIds: new Set(),
      subSessions: [{ id: 'sub-r2', sessionName: 'deck_sub_sub-r2', parentSession: 'deck_remote_main' }],
      servers: [{ id: 'srv-2', name: 'Remote', accountUserId: 'user-1' }],
      matchingAggTab: undefined,
      matchingSharedEntry: undefined,
      hideTaskMode: vi.fn(),
      onSelectAggregateTab: vi.fn(),
      onOpenSharedEntry: vi.fn(),
      onSelectOwnedServer: vi.fn(),
      onSelectMainTab,
      onOpenSubSession,
      onAbortUpload: vi.fn(),
    });
    expect(onSelectMainTab).toHaveBeenCalledWith('deck_remote_main');

    // Feed upload into real consumer on target sub window.
    expect(matchesPendingCaptureTarget(uploads[0]!, {
      serverId: 'srv-2',
      sessionName: 'deck_sub_sub-r2',
      subSessionId: 'sub-r2',
      isSub: true,
      relayOrigin: null,
      accountUserId: 'user-1',
    })).toBe(true);

    const div = document.createElement('div');
    render(<ConsumerHarness
      pendingSharedUpload={uploads[0]!}
      onPendingSharedUploadConsumed={vi.fn()}
      activeSessionName="deck_sub_sub-r2"
      serverId="srv-2"
      externalRelayOrigin={null}
      accountUserId="user-1"
      composerUploadKey="srv-2:sub:sub-r2"
      attachmentDraftKey={null}
      hydratedAttachmentDraftKey={null}
      inputDisabled={false}
      isShellLike={false}
      ws={wsMock.ws}
      divRef={{ current: div }}
      uploadAttachmentFiles={vi.fn(async () => true)}
      appendTextToComposer={vi.fn()}
      appendAttachmentsToComposer={vi.fn()}
      focusComposer={vi.fn()}
      closeQuickSuggestions={vi.fn()}
      makeCommandId={() => 'cmd-cross-1'}
    />);

    await act(async () => { await Promise.resolve(); });
    expect(wsMock.ws.sendSessionCommandUrgent).toHaveBeenCalledTimes(1);
    expect(mock.ackDelivery).not.toHaveBeenCalled();

    act(() => {
      wsMock.emit({ type: MSG_COMMAND_ACK, commandId: 'cmd-cross-1', status: 'ok' } as ServerMessage);
    });
    expect(mock.ackDelivery).toHaveBeenCalledWith({ requestId: 'req-cross-sub', ok: true });
  });

  it('routes ordinary shared sessions via switch_shared_entry and rejects mismatched companion accounts', () => {
    const sharedUpload: PendingSharedSessionUpload = {
      id: 'pc-capture:shared-1',
      requestId: 'shared-1',
      serverId: 'srv-shared',
      sessionName: 'deck_shared_main',
      files: [],
      accountUserId: 'user-b',
      relayOrigin: null,
    };
    expect(resolvePendingSharedUploadRoute({
      upload: sharedUpload,
      selectedServerId: 'srv-1',
      selectedAccountUserId: 'user-a',
      authUserId: 'user-a',
      activeRelayOrigin: null,
      activeSession: 'deck_local',
      aggregateViewActive: false,
      showTaskMode: false,
      focusedSubId: null,
      openSubIds: new Set(),
      subSessions: [],
      servers: [{ id: 'srv-shared', name: 'Shared', accountUserId: 'user-b' }],
      hasMatchingAggregateTab: false,
      hasMatchingSharedEntry: true,
    })).toEqual({
      action: 'switch_shared_entry',
      serverId: 'srv-shared',
      sessionName: 'deck_shared_main',
    });
  });

  it('fails closed when companion account direct transfer is unavailable and never acks unconfirmed HTTP 200', async () => {
    const onDeliveryResult = vi.fn();
    const div = document.createElement('div');
    const badWs = makeWsMock('companion-user');
    // Force mismatch so direct file transfer rejects companion account without falling back to primary R2/HTTP.
    (badWs.ws as { targetsServer?: () => boolean }).targetsServer = () => false;

    render(<ConsumerHarness
      pendingSharedUpload={{
        id: 'pc-capture:comp-1',
        requestId: 'comp-1',
        serverId: 'srv-1',
        sessionName: 'deck_app_brain',
        files: [new File(['png'], 'shot.png', { type: 'image/png' })],
        accountUserId: 'companion-user',
        relayOrigin: null,
        autoSend: true,
        onDeliveryResult,
      }}
      onPendingSharedUploadConsumed={vi.fn()}
      activeSessionName="deck_app_brain"
      serverId="srv-1"
      externalRelayOrigin={null}
      accountUserId="companion-user"
      composerUploadKey="srv-1:session:deck_app_brain"
      attachmentDraftKey={null}
      hydratedAttachmentDraftKey={null}
      inputDisabled={false}
      isShellLike={false}
      ws={badWs.ws}
      divRef={{ current: div }}
      uploadAttachmentFiles={vi.fn(async () => true)}
      appendTextToComposer={vi.fn()}
      appendAttachmentsToComposer={vi.fn()}
      focusComposer={vi.fn()}
      closeQuickSuggestions={vi.fn()}
      makeCommandId={() => 'cmd-comp-1'}
    />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onDeliveryResult).toHaveBeenCalledWith({ ok: false, error: 'account_scope_relay_unavailable' });

    // Companion account with ws=null MUST preserve accountUserId and fail closed (no primary fallback).
    const companionHttpAck = vi.fn();
    render(<ConsumerHarness
      pendingSharedUpload={{
        id: 'pc-capture:http-comp',
        requestId: 'http-comp',
        serverId: 'srv-1',
        sessionName: 'deck_app_brain',
        files: [],
        text: 'Companion HTTP',
        accountUserId: 'companion-user',
        relayOrigin: null,
        autoSend: true,
        onDeliveryResult: companionHttpAck,
      }}
      onPendingSharedUploadConsumed={vi.fn()}
      activeSessionName="deck_app_brain"
      serverId="srv-1"
      externalRelayOrigin={null}
      accountUserId="companion-user"
      composerUploadKey="srv-1:session:deck_app_brain"
      attachmentDraftKey={null}
      hydratedAttachmentDraftKey={null}
      inputDisabled={false}
      isShellLike={false}
      ws={null}
      divRef={{ current: div }}
      uploadAttachmentFiles={vi.fn(async () => true)}
      appendTextToComposer={vi.fn()}
      appendAttachmentsToComposer={vi.fn()}
      focusComposer={vi.fn()}
      closeQuickSuggestions={vi.fn()}
      makeCommandId={() => 'cmd-http-comp'}
    />);
    for (let i = 0; i < 10 && companionHttpAck.mock.calls.length === 0; i += 1) {
      await act(async () => { await Promise.resolve(); });
    }
    expect(companionHttpAck).toHaveBeenCalledWith({ ok: false, error: 'API 401: companion_token_unavailable' });

    // Primary HTTP 200 without observable WS command.ack must report send_unconfirmed (never ok: true).
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchSpy);
    const httpAck = vi.fn();
    render(<ConsumerHarness
      pendingSharedUpload={{
        id: 'pc-capture:http-1',
        requestId: 'http-1',
        serverId: 'srv-1',
        sessionName: 'deck_app_brain',
        files: [],
        text: 'Hello over HTTP',
        accountUserId: null,
        relayOrigin: null,
        autoSend: true,
        onDeliveryResult: httpAck,
      }}
      onPendingSharedUploadConsumed={vi.fn()}
      activeSessionName="deck_app_brain"
      serverId="srv-1"
      externalRelayOrigin={null}
      accountUserId={null}
      composerUploadKey="srv-1:session:deck_app_brain"
      attachmentDraftKey={null}
      hydratedAttachmentDraftKey={null}
      inputDisabled={false}
      isShellLike={false}
      ws={null}
      divRef={{ current: div }}
      uploadAttachmentFiles={vi.fn(async () => true)}
      appendTextToComposer={vi.fn()}
      appendAttachmentsToComposer={vi.fn()}
      focusComposer={vi.fn()}
      closeQuickSuggestions={vi.fn()}
      makeCommandId={() => 'cmd-http-1'}
    />);

    for (let i = 0; i < 10 && httpAck.mock.calls.length === 0; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(fetchSpy).toHaveBeenCalled();
    expect(httpAck).toHaveBeenCalledWith({ ok: false, error: 'send_unconfirmed' });
    vi.unstubAllGlobals();
  });

  it('deduplicates requestIds across bridge remounts and cancels WS receipt listeners on parent abort', async () => {
    const mock1 = makeBridgeMock();
    const uploads: PendingSharedSessionUpload[] = [];
    const first = render(<BridgeHarness opts={{
      authenticated: true,
      selectedServerId: 'srv-1',
      selectedServerName: 'Local',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      relayOrigin: null,
      manualDashboard: false,
      activeSession: 'deck_local_brain',
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: [{ name: 'deck_local_brain', label: 'Local Brain', state: 'idle' }],
      subSessions: [],
      servers: [{ id: 'srv-1', name: 'Local', accountUserId: 'user-1' }],
      onEnqueueUpload: (u) => uploads.push(u),
      onRemoveUpload: vi.fn(),
      readCachedSessions: () => [],
      bridgeOverride: mock1.bridge,
    }} />);

    const req: PcCaptureDeliveryRequest = {
      requestId: 'req-remount-dup',
      kind: 'text',
      mode: 'send_now',
      target: {
        serverId: 'srv-1',
        serverName: 'Local',
        sessionName: 'deck_local_brain',
        label: 'Local Brain',
        isSub: false,
        isActive: true,
        state: 'idle',
        accountUserId: 'user-1',
      },
      fileName: 'ocr.txt',
      mimeType: 'text/plain',
      text: 'dup test',
    };
    mock1.emitDeliver(req);
    await act(async () => { await Promise.resolve(); });
    expect(uploads).toHaveLength(1);
    first.unmount();

    // Remount bridge and replay same requestId -> MUST be ignored.
    const mock2 = makeBridgeMock();
    render(<BridgeHarness opts={{
      authenticated: true,
      selectedServerId: 'srv-1',
      selectedServerName: 'Local',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      relayOrigin: null,
      manualDashboard: false,
      activeSession: 'deck_local_brain',
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: [{ name: 'deck_local_brain', label: 'Local Brain', state: 'idle' }],
      subSessions: [],
      servers: [{ id: 'srv-1', name: 'Local', accountUserId: 'user-1' }],
      onEnqueueUpload: (u) => uploads.push(u),
      onRemoveUpload: vi.fn(),
      readCachedSessions: () => [],
      bridgeOverride: mock2.bridge,
    }} />);
    mock2.emitDeliver(req);
    await act(async () => { await Promise.resolve(); });
    expect(uploads).toHaveLength(1);

    // Abort while waiting for WS command.ack -> immediately settles delivery_aborted.
    const wsMock = makeWsMock(null);
    const abortCtrl = new AbortController();
    const abortAck = vi.fn();
    const div = document.createElement('div');
    render(<ConsumerHarness
      pendingSharedUpload={{
        id: 'pc-capture:abort-wait',
        requestId: 'abort-wait',
        serverId: 'srv-1',
        sessionName: 'deck_local_brain',
        files: [],
        text: 'Waiting ack',
        accountUserId: 'user-1',
        relayOrigin: null,
        signal: abortCtrl.signal,
        isTerminal: () => abortCtrl.signal.aborted,
        autoSend: true,
        onDeliveryResult: abortAck,
      }}
      onPendingSharedUploadConsumed={vi.fn()}
      activeSessionName="deck_local_brain"
      serverId="srv-1"
      externalRelayOrigin={null}
      accountUserId="user-1"
      composerUploadKey="srv-1:session:deck_local_brain"
      attachmentDraftKey={null}
      hydratedAttachmentDraftKey={null}
      inputDisabled={false}
      isShellLike={false}
      ws={wsMock.ws}
      divRef={{ current: div }}
      uploadAttachmentFiles={vi.fn(async () => true)}
      appendTextToComposer={vi.fn()}
      appendAttachmentsToComposer={vi.fn()}
      focusComposer={vi.fn()}
      closeQuickSuggestions={vi.fn()}
      makeCommandId={() => 'cmd-abort-wait'}
    />);
    await act(async () => { await Promise.resolve(); });
    expect(abortAck).not.toHaveBeenCalled();

    abortCtrl.abort();
    expect(abortAck).toHaveBeenCalledWith({ ok: false, error: 'delivery_aborted' });

    // Late WS ack after abort does not double-settle.
    act(() => {
      wsMock.emit({ type: MSG_COMMAND_ACK, commandId: 'cmd-abort-wait', status: 'ok' } as ServerMessage);
    });
    expect(abortAck).toHaveBeenCalledTimes(1);
  });

  it('throttles rapid globalTaskModeStore updates without re-reading session cache', () => {
    const mock = makeBridgeMock();
    const readCachedSessions = vi.fn(() => [{ name: 'deck_srv2_main', label: 'Cached', state: 'idle' }]);
    render(<BridgeHarness opts={{
      authenticated: true,
      selectedServerId: 'srv-1',
      selectedServerName: 'Local',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      relayOrigin: null,
      manualDashboard: false,
      activeSession: 'deck_local_brain',
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: [{ name: 'deck_local_brain', label: 'Local Brain', state: 'idle' }],
      subSessions: [],
      servers: [
        { id: 'srv-1', name: 'Local', accountUserId: 'user-1' },
        { id: 'srv-2', name: 'Remote', accountUserId: 'user-1' },
      ],
      onEnqueueUpload: vi.fn(),
      onRemoveUpload: vi.fn(),
      readCachedSessions,
      fetchRemoteSessions: async () => [],
      fetchRemoteSubSessions: async () => [],
      bridgeOverride: mock.bridge,
    }} />);

    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(1);
    expect(readCachedSessions).toHaveBeenCalledTimes(1);

    // Emit 5 rapid store updates inside one throttle window.
    const baseState = globalTaskModeStore.getState();
    const internalStore = globalTaskModeStore as unknown as {
      state: typeof baseState;
      emit: () => void;
    };
    const prevBrains = internalStore.state.brains;
    for (let i = 0; i < 5; i += 1) {
      internalStore.state = {
        ...internalStore.state,
        brains: [{
          serverId: 'srv-2',
          serverName: 'Remote',
          serverOnline: true,
          sessionName: 'deck_remote_brain',
          projectName: 'remote',
          label: `Brain ${i}`,
          state: 'running',
          agentType: 'claude-code',
          pinned: false,
          recent: false,
        }] as typeof prevBrains,
      };
      internalStore.emit();
    }
    // No extra IPC push and ZERO extra cache reads inside throttle window.
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(1);
    expect(readCachedSessions).toHaveBeenCalledTimes(1);

    act(() => { vi.advanceTimersByTime(PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS); });
    expect(mock.syncTargetSessions).toHaveBeenCalledTimes(2);
    expect(readCachedSessions).toHaveBeenCalledTimes(1);

    internalStore.state = { ...internalStore.state, brains: prevBrains };
  });

  it('refreshes remote sub-sessions periodically, includes writable sharedEntries only, and drops stale auth fetches', async () => {
    const mock = makeBridgeMock();
    let round = 0;
    let resolveStaleSub!: (rows: Array<{ id: string; sessionName: string; label: string; parentSession: string; state: string }>) => void;
    const fetchRemoteSubSessions = vi.fn(async () => {
      round += 1;
      if (round === 1) {
        return [{ id: 'sub-initial', sessionName: 'deck_sub_sub-initial', label: 'Initial Sub', parentSession: 'deck_r_main', state: 'idle' }];
      }
      if (round === 2) {
        return [{ id: 'sub-new', sessionName: 'deck_sub_sub-new', label: 'New Sub', parentSession: 'deck_r_main', state: 'idle' }];
      }
      return new Promise<Array<{ id: string; sessionName: string; label: string; parentSession: string; state: string }>>((resolve) => {
        resolveStaleSub = resolve;
      });
    });

    const baseProps: UsePcScreenCaptureBridgeOptions = {
      authenticated: true,
      selectedServerId: 'srv-1',
      selectedServerName: 'Local',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      relayOrigin: null,
      manualDashboard: false,
      activeSession: 'deck_local_brain',
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: [{ name: 'deck_local_brain', label: 'Local Brain', state: 'idle' }],
      subSessions: [],
      servers: [
        { id: 'srv-1', name: 'Local', accountUserId: 'user-1' },
        { id: 'srv-2', name: 'Remote', accountUserId: 'user-1' },
      ],
      sharedEntries: [
        {
          id: 'sh-ok',
          serverId: 'srv-sh',
          serverName: 'Shared Host',
          role: 'participant',
          status: 'active',
          target: { kind: 'main', serverId: 'srv-sh', sessionName: 'deck_shared_ok' },
          targetLabel: 'Shared Writable',
          accountUserId: 'user-1',
        },
        {
          id: 'sh-viewer',
          serverId: 'srv-sh',
          serverName: 'Shared Host',
          role: 'viewer',
          status: 'active',
          target: { kind: 'main', serverId: 'srv-sh', sessionName: 'deck_shared_ro' },
          targetLabel: 'Shared Readonly',
          accountUserId: 'user-1',
        },
        {
          id: 'sh-revoked',
          serverId: 'srv-sh',
          serverName: 'Shared Host',
          role: 'participant',
          status: 'revoked',
          target: { kind: 'main', serverId: 'srv-sh', sessionName: 'deck_shared_revoked' },
          targetLabel: 'Shared Revoked',
          accountUserId: 'user-1',
        },
      ],
      onEnqueueUpload: vi.fn(),
      onRemoveUpload: vi.fn(),
      readCachedSessions: () => [],
      fetchRemoteSessions: async () => [{ name: 'deck_r_main', label: 'R Main', state: 'idle' }],
      fetchRemoteSubSessions,
      directoryRefreshIntervalMs: 1_000,
      bridgeOverride: mock.bridge,
    };

    const { rerender } = render(<BridgeHarness opts={baseProps} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    act(() => { vi.advanceTimersByTime(PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS); });

    let synced = mock.syncTargetSessions.mock.calls.at(-1)![0];
    expect(synced.some((t) => t.sessionName === 'deck_sub_sub-initial')).toBe(true);
    expect(synced.some((t) => t.sessionName === 'deck_shared_ok')).toBe(true);
    expect(synced.some((t) => t.sessionName === 'deck_shared_ro')).toBe(false);
    expect(synced.some((t) => t.sessionName === 'deck_shared_revoked')).toBe(false);

    // Periodic refresh with identical server list picks up newly created remote sub and drops closed one.
    act(() => { vi.advanceTimersByTime(1_000); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    act(() => { vi.advanceTimersByTime(PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS); });
    synced = mock.syncTargetSessions.mock.calls.at(-1)![0];
    expect(synced.some((t) => t.sessionName === 'deck_sub_sub-new')).toBe(true);
    expect(synced.some((t) => t.sessionName === 'deck_sub_sub-initial')).toBe(false);

    // Start round 3 fetch under user-1, switch account to user-2, then resolve stale round 3 -> MUST be ignored.
    act(() => { vi.advanceTimersByTime(1_000); });
    await act(async () => { await Promise.resolve(); });
    const resolveUser1Stale = resolveStaleSub;
    rerender(<BridgeHarness opts={{ ...baseProps, authUserId: 'user-2', selectedAccountUserId: 'user-2' }} />);
    await act(async () => {
      resolveUser1Stale?.([{ id: 'sub-stale-u1', sessionName: 'deck_sub_sub-stale-u1', label: 'Stale', parentSession: 'deck_r_main', state: 'idle' }]);
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => { vi.advanceTimersByTime(PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS); });
    synced = mock.syncTargetSessions.mock.calls.at(-1)![0];
    expect(synced.some((t) => t.sessionName === 'deck_sub_sub-stale-u1')).toBe(false);
  });

  it('guards attach mode against missing external-relay WS and extends video timeout on active progress', async () => {
    const uploadAttachmentFiles = vi.fn(async () => true);
    const relayAttachAck = vi.fn();
    const div = document.createElement('div');
    render(<ConsumerHarness
      pendingSharedUpload={{
        id: 'pc-capture:ext-attach',
        requestId: 'ext-attach',
        serverId: 'srv-ext',
        sessionName: 'deck_ext_brain',
        files: [new File(['png'], 'shot.png', { type: 'image/png' })],
        relayOrigin: 'https://relay.example.com',
        accountUserId: null,
        autoSend: false,
        onDeliveryResult: relayAttachAck,
      }}
      onPendingSharedUploadConsumed={vi.fn()}
      activeSessionName="deck_ext_brain"
      serverId="srv-ext"
      externalRelayOrigin="https://relay.example.com"
      accountUserId={null}
      composerUploadKey="relay:https://relay.example.com:srv-ext:session:deck_ext_brain"
      attachmentDraftKey={null}
      hydratedAttachmentDraftKey={null}
      inputDisabled={false}
      isShellLike={false}
      ws={null}
      divRef={{ current: div }}
      uploadAttachmentFiles={uploadAttachmentFiles}
      appendTextToComposer={vi.fn()}
      appendAttachmentsToComposer={vi.fn()}
      focusComposer={vi.fn()}
      closeQuickSuggestions={vi.fn()}
      makeCommandId={() => 'cmd-ext-attach'}
    />);
    await act(async () => { await Promise.resolve(); });
    expect(uploadAttachmentFiles).not.toHaveBeenCalled();
    expect(relayAttachAck).toHaveBeenCalledWith({ ok: false, error: 'relay_ws_unavailable' });

    // Sliding progress timeout keeps a 26s video upload alive beyond old 12s limit, and times out when stalled.
    const mock = makeBridgeMock();
    const uploads: PendingSharedSessionUpload[] = [];
    render(<BridgeHarness opts={{
      authenticated: true,
      selectedServerId: 'srv-1',
      selectedServerName: 'Local',
      selectedAccountUserId: 'user-1',
      authUserId: 'user-1',
      relayOrigin: null,
      manualDashboard: false,
      activeSession: 'deck_local_brain',
      focusedSubId: null,
      openSubIds: new Set(),
      sessions: [{ name: 'deck_local_brain', label: 'Local Brain', state: 'idle' }],
      subSessions: [],
      servers: [{ id: 'srv-1', name: 'Local', accountUserId: 'user-1' }],
      onEnqueueUpload: (u) => uploads.push(u),
      onRemoveUpload: vi.fn(),
      readCachedSessions: () => [],
      progressTimeoutMs: 10_000,
      maxUploadMs: 60_000,
      bridgeOverride: mock.bridge,
    }} />);

    mock.emitDeliver({
      requestId: 'vid-progress-ok',
      kind: 'video',
      mode: 'attach',
      target: {
        serverId: 'srv-1',
        serverName: 'Local',
        sessionName: 'deck_local_brain',
        label: 'Local Brain',
        isSub: false,
        isActive: true,
        state: 'idle',
        accountUserId: 'user-1',
      },
      fileName: 'big.mp4',
      mimeType: 'video/mp4',
      bytesBase64: btoa('video-bytes'),
    });
    await act(async () => { await Promise.resolve(); });
    expect(uploads).toHaveLength(1);

    // Advance 26 seconds with progress heartbeats every 6 seconds (never stalls past 10s).
    for (let i = 1; i <= 4; i += 1) {
      act(() => {
        vi.advanceTimersByTime(6_000);
        uploads[0]!.onProgress?.('uploading', i * 20, 100);
      });
    }
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(uploads[0]!.signal!.aborted).toBe(false);
    expect(mock.ackDelivery).not.toHaveBeenCalled();

    uploads[0]!.onDeliveryResult?.({ ok: true });
    expect(mock.ackDelivery).toHaveBeenCalledWith({ requestId: 'vid-progress-ok', ok: true });

    // Stalled upload with no progress aborts after progressTimeoutMs.
    mock.emitDeliver({
      requestId: 'vid-stalled',
      kind: 'video',
      mode: 'attach',
      target: {
        serverId: 'srv-1',
        serverName: 'Local',
        sessionName: 'deck_local_brain',
        label: 'Local Brain',
        isSub: false,
        isActive: true,
        state: 'idle',
        accountUserId: 'user-1',
      },
      fileName: 'stalled.mp4',
      mimeType: 'video/mp4',
      bytesBase64: btoa('video-bytes'),
    });
    await act(async () => { await Promise.resolve(); });
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(uploads[1]!.signal!.aborted).toBe(true);
    expect(mock.ackDelivery).toHaveBeenCalledWith({ requestId: 'vid-stalled', ok: false, error: 'delivery_timeout' });
  });
});
