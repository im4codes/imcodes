import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import type { TransportProvider, TransportSendPayload } from '../../src/agent/transport-provider.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { deliverTransportResendEntry } from '../../src/agent/transport-resend-delivery.js';
import {
  clearAllResend,
  drainResend,
  enqueueResend,
  getFreshResendEntries,
} from '../../src/daemon/transport-resend-queue.js';
import { getTransportQueueStore, resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';

const {
  sendKeysMock,
  sendKeysDelayedEnterMock,
  sendRawInputMock,
  getSessionMock,
  listSessionsMock,
  getTransportRuntimeMock,
  timelineEmitMock,
} = vi.hoisted(() => ({
  sendKeysMock: vi.fn(),
  sendKeysDelayedEnterMock: vi.fn(),
  sendRawInputMock: vi.fn(),
  getSessionMock: vi.fn(),
  listSessionsMock: vi.fn(() => []),
  getTransportRuntimeMock: vi.fn(),
  timelineEmitMock: vi.fn(),
}));

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: listSessionsMock,
  getSession: getSessionMock,
  upsertSession: vi.fn(),
  removeSession: vi.fn(),
  updateSessionState: vi.fn(),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  startProject: vi.fn(),
  stopProject: vi.fn(),
  teardownProject: vi.fn(),
  getTransportRuntime: getTransportRuntimeMock,
  launchTransportSession: vi.fn().mockResolvedValue(undefined),
  isProviderSessionBound: vi.fn(() => false),
  persistSessionRecord: vi.fn(),
  relaunchSessionWithSettings: vi.fn(),
  stopTransportRuntimeSession: vi.fn(),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  BACKEND: 'tmux',
  sendKeys: sendKeysMock,
  sendKeysDelayedEnter: sendKeysDelayedEnterMock,
  sendRawInput: sendRawInputMock,
  resizeSession: vi.fn(),
  sendKey: vi.fn(),
  getPaneStartCommand: vi.fn(),
  preparePrivateInputWriter: vi.fn(),
}));

vi.mock('../../src/router/message-router.js', () => ({ routeMessage: vi.fn() }));
vi.mock('../../src/daemon/terminal-streamer.js', () => ({ terminalStreamer: { subscribe: vi.fn(), unsubscribe: vi.fn(), start: vi.fn(), stop: vi.fn(), invalidateSize: vi.fn() } }));
vi.mock('../../src/daemon/timeline-emitter.js', () => ({ timelineEmitter: { emit: timelineEmitMock, on: vi.fn(() => () => {}), off: vi.fn(), epoch: 0, replay: vi.fn(() => ({ events: [], truncated: false })) } }));
vi.mock('../../src/daemon/timeline-store.js', () => ({ timelineStore: { append: vi.fn(), read: vi.fn(() => []), readPreferred: vi.fn(async () => []), readByTypesPreferred: vi.fn(() => []), clear: vi.fn() } }));
vi.mock('../../src/daemon/subsession-manager.js', () => ({ startSubSession: vi.fn(), stopSubSession: vi.fn(), rebuildSubSessions: vi.fn(), detectShells: vi.fn().mockResolvedValue([]), readSubSessionResponse: vi.fn(), subSessionName: (id: string) => `deck_sub_${id}` }));
vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({ startP2pRun: vi.fn(), cancelP2pRun: vi.fn(), getP2pRun: vi.fn(() => undefined), listP2pRuns: vi.fn(() => []), serializeP2pRun: vi.fn() }));
vi.mock('../../src/daemon/opencode-watcher.js', () => ({ startWatching: vi.fn(), stopWatching: vi.fn(), isWatching: vi.fn(() => false), scheduleCatchup: vi.fn() }));
vi.mock('../../src/daemon/session-list.js', () => ({ buildSessionList: vi.fn(async () => []) }));
vi.mock('../../src/daemon/repo-handler.js', () => ({ handleRepoCommand: vi.fn() }));
vi.mock('../../src/daemon/file-transfer-handler.js', () => ({ handleFileUpload: vi.fn(), handleFileUploadFetch: vi.fn(), handleFileDownload: vi.fn(), createProjectFileHandle: vi.fn(), createProjectFileHandleFromValidatedPath: vi.fn(), tryCreateProjectFileHandle: vi.fn(), lookupAttachment: vi.fn(() => undefined) }));
vi.mock('../../src/daemon/preview-relay.js', () => ({ handlePreviewCommand: vi.fn() }));
vi.mock('../../src/daemon/provider-sessions.js', () => ({ listProviderSessions: vi.fn(() => []) }));
vi.mock('../../src/util/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/util/imc-dir.js', () => ({ ensureImcDir: vi.fn().mockResolvedValue('/tmp/imc'), imcSubDir: vi.fn((dir: string, sub: string) => `${dir}/.imc/${sub}`) }));
vi.mock('../../src/daemon/supervision-broker.js', () => ({ supervisionBroker: { decide: vi.fn() } }));
vi.mock('../../src/daemon/supervision-automation.js', () => ({ supervisionAutomation: { init: vi.fn(), setServerLink: vi.fn(), cancelSession: vi.fn(), queueTaskIntent: vi.fn(), updateQueuedTaskIntent: vi.fn(), removeQueuedTaskIntent: vi.fn(), registerTaskIntent: vi.fn(), applySnapshotUpdate: vi.fn() } }));
vi.mock('../../src/daemon/git-remote-clone.js', () => ({ maybeCloneGitRemoteToDirectory: vi.fn(async ({ targetDir }: { targetDir: string }) => targetDir) }));

import { clearProcessAutomationQueuesForTest, handleWebCommand } from '../../src/daemon/command-handler.js';

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('daemon targetMachine preamble injection', () => {
  const serverLink = {
    send: vi.fn(),
    sendBinary: vi.fn(),
    sendTimelineEvent: vi.fn(),
    daemonVersion: '0.1.0',
    supportsIncognitoSessions: () => true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearProcessAutomationQueuesForTest();
    listSessionsMock.mockReturnValue([]);
    getTransportRuntimeMock.mockReturnValue(undefined);
  });

  it('injects sanitized <imcodes-target-machine> preamble into transport send preamble arg while keeping timeline display clean', async () => {
    const runtimeSend = vi.fn(() => 'sent' as const);
    getSessionMock.mockImplementation((name: string) =>
      name === 'deck_proj_brain'
        ? { name, projectName: 'proj', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', projectDir: '/tmp/proj', state: 'idle' }
        : undefined,
    );
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'prov-1',
      send: runtimeSend,
      isPending: false,
      getSendStatus: () => 'idle',
    });

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_brain',
      text: 'open notepad on my desktop',
      commandId: 'cmd-tm-1',
      targetMachine: { nodeId: '1234567890', displayName: 'Office <PC>"\nHost' },
    }, serverLink as any);
    await flushAsync();

    expect(runtimeSend).toHaveBeenCalledTimes(1);
    const [displayText, , , agentMessagePreamble] = runtimeSend.mock.calls[0]!;
    expect(displayText).toBe('open notepad on my desktop');
    expect(agentMessagePreamble).toContain('<imcodes-target-machine nodeId="1234567890" name="Office PCHost">');
    expect(agentMessagePreamble).toContain('machine="1234567890"');

    // Timeline user.message keeps clean user text without XML preamble.
    const userMsgCall = timelineEmitMock.mock.calls.find((c) => c[1] === 'user.message');
    expect(userMsgCall?.[2]).toMatchObject({ text: 'open notepad on my desktop' });
  });

  it('does not inject targetMachine preamble when targetMachine is absent or invalid', async () => {
    const runtimeSend = vi.fn(() => 'sent' as const);
    getSessionMock.mockImplementation((name: string) =>
      name === 'deck_proj_brain'
        ? { name, projectName: 'proj', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', projectDir: '/tmp/proj', state: 'idle' }
        : undefined,
    );
    getTransportRuntimeMock.mockReturnValue({
      providerSessionId: 'prov-1',
      send: runtimeSend,
      isPending: false,
      getSendStatus: () => 'idle',
    });

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_brain',
      text: 'plain agent prompt',
      commandId: 'cmd-tm-default',
    }, serverLink as any);
    await flushAsync();

    expect(runtimeSend).toHaveBeenCalledTimes(1);
    expect(runtimeSend.mock.calls[0]![0]).toBe('plain agent prompt');
    expect(runtimeSend.mock.calls[0]![3]).toBeUndefined();
  });

  it('injects targetMachine preamble for non-shell process agents and omits it verbatim for shell/script sessions', async () => {
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_cc_brain') {
        return { name, projectName: 'proj', role: 'brain', agentType: 'claude-code', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' };
      }
      if (name === 'deck_sub_sh1') {
        return { name, projectName: 'proj', role: 'w1', agentType: 'shell', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' };
      }
      if (name === 'deck_sub_sc1') {
        return { name, projectName: 'proj', role: 'w1', agentType: 'script', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' };
      }
      return undefined;
    });

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_cc_brain',
      text: 'check local desktop',
      commandId: 'cmd-tm-proc',
      targetMachine: { nodeId: '1234567890', displayName: 'My Laptop' },
    }, serverLink as any);
    await vi.waitFor(() => {
      expect(sendKeysDelayedEnterMock.mock.calls.some((c) => c[0] === 'deck_cc_brain')).toBe(true);
    }, { timeout: 4000 });

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_sub_sh1',
      text: 'uname -a',
      commandId: 'cmd-tm-shell',
      targetMachine: { nodeId: '1234567890', displayName: 'My Laptop' },
    }, serverLink as any);
    await vi.waitFor(() => {
      expect(sendKeysDelayedEnterMock.mock.calls.some((c) => c[0] === 'deck_sub_sh1')).toBe(true);
    }, { timeout: 4000 });

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_sub_sc1',
      text: 'ls -la',
      commandId: 'cmd-tm-script',
      targetMachine: { nodeId: '1234567890', displayName: 'My Laptop' },
    }, serverLink as any);
    await vi.waitFor(() => {
      expect(sendKeysDelayedEnterMock.mock.calls.some((c) => c[0] === 'deck_sub_sc1')).toBe(true);
    }, { timeout: 4000 });

    const ccCall = sendKeysDelayedEnterMock.mock.calls.find((c) => c[0] === 'deck_cc_brain');
    const shCall = sendKeysDelayedEnterMock.mock.calls.find((c) => c[0] === 'deck_sub_sh1');
    const scCall = sendKeysDelayedEnterMock.mock.calls.find((c) => c[0] === 'deck_sub_sc1');
    expect(ccCall?.[1]).toContain('<imcodes-target-machine nodeId="1234567890" name="My Laptop">');
    expect(ccCall?.[1]).toContain('check local desktop');
    expect(shCall?.[1]).toBe('uname -a');
    expect(scCall?.[1]).toBe('ls -la');
  });

  it('suppresses target preamble for /compact on transport and ! shell escapes on process sessions while attaching on follow-ups', async () => {
    const runtimeSend = vi.fn(() => 'sent' as const);
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_proj_brain') {
        return { name, projectName: 'proj', role: 'brain', agentType: 'claude-code-sdk', runtimeType: 'transport', projectDir: '/tmp/proj', state: 'idle' };
      }
      if (name === 'deck_cc_brain') {
        return { name, projectName: 'proj', role: 'brain', agentType: 'claude-code', runtimeType: 'process', projectDir: '/tmp/proj', state: 'idle' };
      }
      return undefined;
    });
    getTransportRuntimeMock.mockImplementation((name: string) =>
      name === 'deck_proj_brain'
        ? {
            providerSessionId: 'prov-1',
            send: runtimeSend,
            clearSession: vi.fn().mockResolvedValue(undefined),
            isPending: false,
            getSendStatus: () => 'idle',
          }
        : undefined,
    );

    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_brain',
      text: '/compact',
      commandId: 'cmd-tm-compact',
      targetMachine: { nodeId: '1000000001', displayName: 'Win Box' },
    }, serverLink as any);
    await flushAsync();
    expect(runtimeSend).toHaveBeenCalledTimes(1);
    expect(runtimeSend.mock.calls[0]?.[0]).toBe('/compact');
    expect(String(runtimeSend.mock.calls[0]?.[3] ?? '')).not.toContain('<imcodes-target-machine');
    expect(runtimeSend.mock.calls[0]?.[4]?.targetMachineNodeId).toBeUndefined();

    runtimeSend.mockClear();
    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_proj_brain',
      text: 'check disk',
      commandId: 'cmd-tm-follow',
      targetMachine: { nodeId: '1000000001', displayName: 'Win Box' },
    }, serverLink as any);
    await flushAsync();
    expect(runtimeSend).toHaveBeenCalledTimes(1);
    expect(runtimeSend.mock.calls[0]?.[0]).toBe('check disk');
    expect(String(runtimeSend.mock.calls[0]?.[3] ?? '')).toContain('<imcodes-target-machine nodeId="1000000001" name="Win Box">');
    expect(runtimeSend.mock.calls[0]?.[4]).toMatchObject({ targetMachineNodeId: '1000000001' });

    // Process `!ls -la` must stay completely free of <imcodes-target-machine>.
    sendKeysDelayedEnterMock.mockClear();
    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_cc_brain',
      text: '!ls -la',
      commandId: 'cmd-tm-bang',
      targetMachine: { nodeId: '1000000001', displayName: 'Win Box' },
    }, serverLink as any);
    await vi.waitFor(() => {
      const texts = sendKeysDelayedEnterMock.mock.calls.filter((c) => c[0] === 'deck_cc_brain').map((c) => c[1]);
      expect(texts).toEqual(['!', 'ls -la']);
    }, { timeout: 2_000 });
    for (const c of sendKeysDelayedEnterMock.mock.calls) {
      expect(String(c[1])).not.toContain('<imcodes-target-machine');
    }

    // Normal process prompt on same session attaches <imcodes-target-machine>.
    sendKeysDelayedEnterMock.mockClear();
    handleWebCommand({
      type: 'session.send',
      sessionName: 'deck_cc_brain',
      text: 'inspect logs',
      commandId: 'cmd-tm-proc-next',
      targetMachine: { nodeId: '1000000001', displayName: 'Win Box' },
    }, serverLink as any);
    await vi.waitFor(() => {
      expect(sendKeysDelayedEnterMock.mock.calls.some((c) => c[0] === 'deck_cc_brain')).toBe(true);
    }, { timeout: 2_000 });
    const normProcCall = sendKeysDelayedEnterMock.mock.calls.find((c) => c[0] === 'deck_cc_brain');
    expect(String(normProcCall?.[1])).toContain('<imcodes-target-machine nodeId="1000000001" name="Win Box">');
    expect(String(normProcCall?.[1])).toContain('inspect logs');
  });
});

function makeQueuedProvider() {
  const completeCbs = new Set<(sessionId: string, msg: AgentMessage) => void>();
  const statusCbs = new Set<(sessionId: string, status: { status: string }) => void>();
  const resolvers: Array<() => void> = [];
  const sentPayloads: TransportSendPayload[] = [];

  const provider: TransportProvider = {
    id: 'test-transport',
    connectionMode: 'persistent',
    sessionOwnership: 'provider',
    capabilities: {
      streaming: true,
      toolCalling: false,
      approval: false,
      sessionRestore: false,
      multiTurn: true,
      attachments: false,
      contextSupport: 'full-normalized-context-injection',
    },
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    createSession: vi.fn().mockResolvedValue('provider-session-1'),
    endSession: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    respondApproval: vi.fn().mockResolvedValue(undefined),
    send: vi.fn(async (_sid: string, payload: TransportSendPayload) => {
      sentPayloads.push(payload);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
    }),
    onDelta: (_cb: (sid: string, d: MessageDelta) => void) => () => undefined,
    onComplete: (cb: (sid: string, msg: AgentMessage) => void) => {
      completeCbs.add(cb);
      return () => { completeCbs.delete(cb); };
    },
    onError: () => () => undefined,
    onApprovalRequest: () => undefined,
    onStatus: (cb: (sid: string, status: { status: string }) => void) => {
      statusCbs.add(cb);
      return () => { statusCbs.delete(cb); };
    },
    onUsage: () => () => undefined,
    onToolCall: () => () => undefined,
  } as unknown as TransportProvider;

  const finishTurn = async () => {
    const res = resolvers.shift();
    if (res) res();
    await new Promise((r) => setTimeout(r, 5));
    for (const cb of completeCbs) {
      cb('provider-session-1', { id: 'a1', sessionId: 'provider-session-1', role: 'assistant', text: 'ok' } as unknown as AgentMessage);
    }
    for (const cb of statusCbs) cb('provider-session-1', { status: 'idle' });
    await new Promise((r) => setTimeout(r, 10));
  };

  return { provider, sentPayloads, finishTurn };
}

describe('Target Machine queue splitting & durable resend isolation', () => {
  let queueDbDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    queueDbDir = mkdtempSync(join(tmpdir(), 'imcodes-tm-queue-'));
    resetTransportQueueStoreForTests(join(queueDbDir, 'queue.db'));
    clearAllResend();
  });

  afterEach(() => {
    clearAllResend();
    resetTransportQueueStoreForTests();
    rmSync(queueDbDir, { recursive: true, force: true });
  });

  it('splits TransportSessionRuntime queued batches across target machines and keeps publicPendingEntries target-free', async () => {
    const { provider, sentPayloads, finishTurn } = makeQueuedProvider();
    const runtime = new TransportSessionRuntime(provider, 'deck_tm_split');
    await runtime.initialize({ sessionName: 'deck_tm_split', agentType: 'claude-code' } as any);

    expect(runtime.send('initial turn', 'm0')).toBe('sent');
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(1));

    const p1 = '<imcodes-target-machine nodeId="1000000001">Win</imcodes-target-machine>';
    const p2 = '<imcodes-target-machine nodeId="1000000002">Mac</imcodes-target-machine>';
    expect(runtime.send('run win check', 'm1', undefined, p1, { targetMachineNodeId: '1000000001' })).toBe('queued');
    expect(runtime.send('run mac check', 'm2', undefined, p2, { targetMachineNodeId: '1000000002' })).toBe('queued');
    expect(runtime.send('run agent check', 'm3')).toBe('queued');
    expect(runtime.send('mac followup A', 'm4', undefined, p2, { targetMachineNodeId: '1000000002' })).toBe('queued');
    expect(runtime.send('mac followup B', 'm5', undefined, p2, { targetMachineNodeId: '1000000002' })).toBe('queued');

    for (const entry of runtime.pendingEntries) {
      expect(entry).not.toHaveProperty('targetMachineNodeId');
    }

    await finishTurn();
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(2));
    expect(sentPayloads[1].assembledMessage).toContain('nodeId="1000000001"');
    expect(sentPayloads[1].assembledMessage).toContain('run win check');
    expect(sentPayloads[1].assembledMessage).not.toContain('run mac check');

    await finishTurn();
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(3));
    expect(sentPayloads[2].assembledMessage).toContain('nodeId="1000000002"');
    expect(sentPayloads[2].assembledMessage).toContain('run mac check');
    expect(sentPayloads[2].assembledMessage).not.toContain('run agent check');

    await finishTurn();
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(4));
    expect(sentPayloads[3].assembledMessage).not.toContain('<imcodes-target-machine');
    expect(sentPayloads[3].assembledMessage).toContain('run agent check');

    await finishTurn();
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(5));
    expect(sentPayloads[4].assembledMessage).toContain('nodeId="1000000002"');
    expect(sentPayloads[4].assembledMessage).toContain('mac followup A');
    expect(sentPayloads[4].assembledMessage).toContain('mac followup B');
    await finishTurn();
    await runtime.kill();
  });

  it('keeps /compact raw inside TransportSessionRuntime.send even when targetMachineNodeId and target preamble are passed', async () => {
    const { provider, sentPayloads, finishTurn } = makeQueuedProvider();
    const runtime = new TransportSessionRuntime(provider, 'deck_tm_slash');
    await runtime.initialize({ sessionName: 'deck_tm_slash', agentType: 'claude-code' } as any);

    const p1 = '<imcodes-target-machine nodeId="1000000001">Win</imcodes-target-machine>';
    expect(runtime.send('/compact', 's1', undefined, p1, { targetMachineNodeId: '1000000001' })).toBe('sent');
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(1));
    expect(sentPayloads[0].assembledMessage).toBe('/compact');
    expect(sentPayloads[0].assembledMessage).not.toContain('<imcodes-target-machine');
    await finishTurn();
    await runtime.kill();
  });

  it('preserves per-entry targetMachineNodeId across resend enqueue and deliverTransportResendEntry', async () => {
    enqueueResend('deck_resend_tm', {
      commandId: 'r1',
      clientMessageId: 'r1',
      text: 'on node 1',
      queuedAt: Date.now(),
      targetMachineNodeId: '1000000001',
    });
    enqueueResend('deck_resend_tm', {
      commandId: 'r2',
      clientMessageId: 'r2',
      text: 'on node 2',
      queuedAt: Date.now(),
      targetMachineNodeId: '1000000002',
    });
    enqueueResend('deck_resend_tm', {
      commandId: 'r3',
      clientMessageId: 'r3',
      text: 'on agent host',
      queuedAt: Date.now(),
    });

    const entries = getFreshResendEntries('deck_resend_tm');
    expect(entries.map((e) => e.targetMachineNodeId)).toEqual(['1000000001', '1000000002', undefined]);

    const runtimeSend = vi.fn(() => 'sent' as const);
    const fakeRuntime = {
      send: runtimeSend,
      appendExternalMessageToActiveTurn: vi.fn(),
    } as any;

    await drainResend('deck_resend_tm', async (entry) => deliverTransportResendEntry(fakeRuntime, entry));
    expect(runtimeSend).toHaveBeenCalledTimes(3);
    expect(runtimeSend.mock.calls[0]?.[4]).toMatchObject({ targetMachineNodeId: '1000000001' });
    expect(runtimeSend.mock.calls[1]?.[4]).toMatchObject({ targetMachineNodeId: '1000000002' });
    expect(runtimeSend.mock.calls[2]?.[4]?.targetMachineNodeId).toBeUndefined();
  });

  it('preserves a locked target through an ordinary queued message edit across SQLite edit and restart rehydration', async () => {
    const { provider, sentPayloads, finishTurn } = makeQueuedProvider();
    const runtime1 = new TransportSessionRuntime(provider, 'deck_tm_edit');
    await runtime1.initialize({ sessionName: 'deck_tm_edit', agentType: 'claude-code' } as any);

    expect(runtime1.send('initial turn', 'e0')).toBe('sent');
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(1));

    const p1 = '<imcodes-target-machine nodeId="1000000001" name="Win Box">route node 1</imcodes-target-machine>';
    expect(runtime1.send('run win check', 'e1', undefined, `alias legend\n\n${p1}`, { targetMachineNodeId: '1000000001' })).toBe('queued');

    // Mirror command-handler edit flow: runtime edit + store.edit without passing target fields.
    expect(runtime1.editPendingMessage('e1', 'edited win check')).toBe(true);
    getTransportQueueStore().edit('deck_tm_edit', 'e1', 'edited win check', undefined, { providerText: 'edited win check' });

    // Edit must survive runtime drain cleanly AND preserve target across restart/rehydrate.
    await finishTurn();
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(2));
    expect(sentPayloads[1].assembledMessage).toContain('nodeId="1000000001"');
    expect(sentPayloads[1].assembledMessage).toContain('edited win check');
    expect(sentPayloads[1].assembledMessage).not.toContain('alias legend');

    // Also verify edit -> restart/rehydrate -> drain before draining e2 from SQLite.
    await finishTurn();
    expect(runtime1.send('busy turn', 'e_busy')).toBe('sent');
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(3));
    expect(runtime1.send('second win check', 'e2', undefined, p1, { targetMachineNodeId: '1000000001' })).toBe('queued');
    expect(runtime1.editPendingMessage('e2', 'edited after restart')).toBe(true);
    getTransportQueueStore().edit('deck_tm_edit', 'e2', 'edited after restart', undefined, {});
    await runtime1.kill({ preserveTransportQueue: true });

    const { provider: provider2, sentPayloads: sent2, finishTurn: finish2 } = makeQueuedProvider();
    const runtime2 = new TransportSessionRuntime(provider2, 'deck_tm_edit');
    await runtime2.initialize({ sessionName: 'deck_tm_edit', agentType: 'claude-code' } as any);
    runtime2.rehydratePendingFromStore('restart');
    expect(runtime2.drainPendingIfNoActiveTurn('restart')).toBe(true);
    await vi.waitFor(() => expect(sent2).toHaveLength(1));
    expect(sent2[0].assembledMessage).toContain('nodeId="1000000001"');
    expect(sent2[0].assembledMessage).toContain('edited after restart');
    await finish2();
    await runtime2.kill();
  });

  it('admits active-turn appends only for matching target with target preamble, and defers mismatched targets A->B/default to FIFO', async () => {
    const { provider, sentPayloads, finishTurn } = makeQueuedProvider();
    const activeDelegations: Array<{ text: string }> = [];
    provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    provider.notifyActiveDelegation = vi.fn(async (_sid: string, notification: { text: string }) => {
      activeDelegations.push({ text: notification.text });
      return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
    });

    const runtime = new TransportSessionRuntime(provider, 'deck_tm_append');
    await runtime.initialize({ sessionName: 'deck_tm_append', agentType: 'claude-code' } as any);

    const pA = '<imcodes-target-machine nodeId="1000000001" name="Win A">route A</imcodes-target-machine>';
    const pB = '<imcodes-target-machine nodeId="1000000002" name="Mac B">route B</imcodes-target-machine>';

    // Active turn targets node A (1000000001).
    expect(runtime.send('turn A', 'a0', undefined, pA, { targetMachineNodeId: '1000000001' })).toBe('sent');
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(1));

    // Queue same-target (A), mismatched target (B), and default Agent host.
    expect(runtime.send('same A followup', 'a1', undefined, pA, { targetMachineNodeId: '1000000001' })).toBe('queued');
    expect(runtime.send('other B task', 'b1', undefined, pB, { targetMachineNodeId: '1000000002' })).toBe('queued');
    expect(runtime.send('default host task', 'd1')).toBe('queued');

    // Append [a1, b1, d1]: a1 appends to active turn A with <imcodes-target-machine nodeId="1000000001">; b1 and d1 defer cleanly!
    const appendRes = await runtime.appendPendingMessagesToActiveTurn(['a1', 'b1', 'd1'], 'notif-1');
    expect(appendRes.status).toBe('deferred');
    expect(activeDelegations).toHaveLength(1);
    expect(activeDelegations[0]!.text).toContain('<imcodes-target-machine nodeId="1000000001" name="Win A">');
    expect(activeDelegations[0]!.text).toContain('same A followup');

    // Mismatched entries b1 and d1 stay in FIFO and drain in separate turns after A finishes.
    await finishTurn();
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(2));
    expect(sentPayloads[1].assembledMessage).toContain('nodeId="1000000002"');
    expect(sentPayloads[1].assembledMessage).toContain('other B task');

    await finishTurn();
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(3));
    expect(sentPayloads[2].assembledMessage).not.toContain('<imcodes-target-machine');
    expect(sentPayloads[2].assembledMessage).toContain('default host task');
    await finishTurn();
    await runtime.kill();
  });
});
