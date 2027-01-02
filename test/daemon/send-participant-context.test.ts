/**
 * tsk_854675e1e2: a shared-session participant's message makes the owner's agent run a turn under restricted authority. The agent could
 * previously `send_message` ANY sibling session and that session ran the request as an ordinary owner turn (no stamp, and the delivery
 * could be appended into an owner turn already running). The sender's participant context now travels with the message.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../src/store/session-store.js';
import { SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON } from '../../shared/supervision-config.js';

const mocks = vi.hoisted(() => ({
  sessions: new Map<string, unknown>(),
  runtimes: new Map<string, unknown>(),
  processSend: vi.fn(async (_name: string, _text: string, options?: { onTyped?: () => void }) => { options?.onTyped?.(); }),
}));

vi.mock('../../src/daemon/command-handler.js', () => ({
  clearTransportConversation: vi.fn(),
  handoffSessionConversation: vi.fn(async () => undefined),
  supportsTransportClear: () => true,
  supportsProcessClear: () => false,
  switchSessionModelNow: vi.fn(),
  sendProcessSessionMessageForAutomation: mocks.processSend,
  stopSessionNow: vi.fn(() => true),
}));
vi.mock('../../src/agent/session-manager.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getTransportRuntime: (name: string) => mocks.runtimes.get(name),
}));
vi.mock('../../src/store/session-store.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSession: (name: string) => mocks.sessions.get(name),
}));

// session-dispatch first: it and session-manager import each other, and the mocked session-manager must be what both bind to.
const { buildServerMemberSharedActorOption, dispatchSessionMessage } = await import('../../src/daemon/session-dispatch.js');
const { readSenderOwnerMachineAuthority, readSenderParticipantTurn, AMBIGUOUS_PARTICIPANT_ACTOR } = await import('../../src/daemon/sender-participant-turn.js');
const {
  bindProcessSharedMachineActivity,
  clearProcessSharedMachineAuthoritiesForTests,
  readProcessSharedMachineAuthority,
} = await import('../../src/daemon/shared-machine-authority-context.js');
const { SHARED_MACHINE_ACTIVITY_KIND } = await import('../../shared/shared-machine-authority.js');
const { IMCODES_EXTERNAL_CLI_SENDER } = await import('../../shared/imcodes-send.js');
const { MEMORY_MCP_SEND_DELIVERY_MODES } = await import('../../shared/memory-mcp-contracts.js');

function record(name: string, patch: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name, projectName: 'proj', projectDir: '/repo', role: 'w1', agentType: 'codex-sdk', runtimeType: 'transport', state: 'idle',
    restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1, sessionInstanceId: `inst-${name}`, runtimeEpoch: `epoch-${name}`, ...patch,
  } as SessionRecord;
}

/** A sender runtime whose active turn was started by `actors` (empty = an owner turn). */
function senderRuntime(actors: string[], authority: string | null, ownerAuthority: string | null = null) {
  return {
    requiresSharedMachineAuthority: () => actors.length > 0,
    getActiveSharedMachineAuthority: () => (actors.length > 0 ? authority : null),
    getActiveOwnerMachineAuthority: () => (actors.length === 0 ? ownerAuthority : null),
    activeDispatchEntries: actors.map((actorUserId) => ({ sharedActor: { actorUserId, effectiveActorRole: 'participant' } })),
  };
}

beforeEach(() => {
  mocks.sessions.clear();
  mocks.runtimes.clear();
  mocks.processSend.mockClear();
  clearProcessSharedMachineAuthoritiesForTests();
});
afterEach(() => clearProcessSharedMachineAuthoritiesForTests());

describe('readSenderParticipantTurn', () => {
  it('reads a transport sender: the single participant and token, a placeholder and no token when several', () => {
    mocks.sessions.set('deck_proj_brain', record('deck_proj_brain'));
    mocks.runtimes.set('deck_proj_brain', senderRuntime(['participant-1'], 'jwt-1'));
    expect(readSenderParticipantTurn('deck_proj_brain')).toEqual({ actorUserId: 'participant-1', authority: 'jwt-1' });
    mocks.runtimes.set('deck_proj_brain', senderRuntime(['participant-1', 'participant-2'], null));
    expect(readSenderParticipantTurn('deck_proj_brain')).toEqual({ actorUserId: AMBIGUOUS_PARTICIPANT_ACTOR, authority: null });
  });

  it('is null for an owner turn, an unknown session and no sender', () => {
    mocks.sessions.set('deck_proj_brain', record('deck_proj_brain'));
    mocks.runtimes.set('deck_proj_brain', senderRuntime([], null));
    expect(readSenderParticipantTurn('deck_proj_brain')).toBeNull();
    expect(readSenderParticipantTurn('deck_proj_nobody')).toBeNull();
    expect(readSenderParticipantTurn(null)).toBeNull();
  });

  it('reads a process sender from its participant window', () => {
    const sender = record('deck_proj_w2', { runtimeType: 'process', agentType: 'claude-code' });
    mocks.sessions.set(sender.name, sender);
    bindProcessSharedMachineActivity(sender.name, { sessionInstanceId: sender.sessionInstanceId!, runtimeEpoch: sender.runtimeEpoch! },
      { kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT, actorUserId: 'participant-9', authority: 'jwt-9' });
    expect(readSenderParticipantTurn(sender.name)).toEqual({ actorUserId: 'participant-9', authority: 'jwt-9' });
  });
});

describe('the actor stamp of an agent-to-agent message', () => {
  const caller = { userId: 'owner', sessionName: 'deck_proj_brain', projectName: 'proj', projectRoot: '/repo' };

  it('carries the participant and their authority when the sender is in a participant turn', () => {
    const sender = record('deck_proj_brain', { runtimeType: 'transport' });
    mocks.sessions.set(sender.name, sender);
    mocks.runtimes.set(sender.name, senderRuntime(['participant-1'], 'jwt-1'));
    const target = record('deck_proj_w1', { runtimeType: 'process', agentType: 'claude-code' });
    const stamp = buildServerMemberSharedActorOption(caller, sender, target, 'msg-1', 1000);
    expect(stamp.sharedActor).toMatchObject({ actorUserId: 'participant-1', effectiveActorRole: 'participant' });
    expect(stamp.sharedMachineAuthority).toBe('jwt-1');
    expect(stamp.deliveryMode).toBeUndefined();
  });

  it('keeps the ordinary stamp for an owner turn (no participant claim, no forced queue)', () => {
    const sender = record('deck_sub_abc');
    mocks.sessions.set(sender.name, sender);
    mocks.runtimes.set(sender.name, senderRuntime([], null));
    const target = record('deck_proj_w1');
    const stamp = buildServerMemberSharedActorOption({ ...caller, sessionName: 'deck_sub_abc' }, sender, target, 'msg-2', 1000);
    expect(stamp.sharedActor).toMatchObject({ effectiveActorRole: 'server-member' });
    expect(stamp.sharedMachineAuthority).toBeUndefined();
    expect(stamp.deliveryMode).toBeUndefined();
  });
});

describe('dispatch of a participant-stamped message', () => {
  const stamped = (sender: string, target: SessionRecord) => buildServerMemberSharedActorOption(
    { userId: 'owner', sessionName: sender, projectName: 'proj', projectRoot: '/repo' },
    mocks.sessions.get(sender) as SessionRecord, target, 'msg-x', 1000,
  );

  it('binds a PROCESS target to the participant: its next turn is restricted and carries the participant\'s authority', async () => {
    const sender = record('deck_proj_brain');
    mocks.sessions.set(sender.name, sender);
    mocks.runtimes.set(sender.name, senderRuntime(['participant-1'], 'jwt-1'));
    const target = record('deck_proj_w1', { runtimeType: 'process', agentType: 'claude-code' });
    mocks.sessions.set(target.name, target);
    expect(readProcessSharedMachineAuthority(target.name, { sessionInstanceId: target.sessionInstanceId!, runtimeEpoch: target.runtimeEpoch! }))
      .toEqual({ required: false, authority: null });

    await dispatchSessionMessage(target, 'run exec_remote on the build machine', {
      dispatchId: 'd1' as never, messageId: 'm1' as never, ...stamped(sender.name, target),
    } as never);

    expect(mocks.processSend).toHaveBeenCalledTimes(1);
    expect(readProcessSharedMachineAuthority(target.name, { sessionInstanceId: target.sessionInstanceId!, runtimeEpoch: target.runtimeEpoch! }))
      .toEqual({ required: true, authority: 'jwt-1' });
  });

  it('does not bind a process target for an owner-authored message', async () => {
    const target = record('deck_proj_w3', { runtimeType: 'process', agentType: 'claude-code' });
    await dispatchSessionMessage(target, 'ordinary', { dispatchId: 'd2' as never, messageId: 'm2' as never } as never);
    expect(readProcessSharedMachineAuthority(target.name, { sessionInstanceId: target.sessionInstanceId!, runtimeEpoch: target.runtimeEpoch! }))
      .toEqual({ required: false, authority: null });
  });

  it('hands a TRANSPORT target the stamp and the token, and appends it into a running turn', async () => {
    const sender = record('deck_proj_brain');
    mocks.sessions.set(sender.name, sender);
    mocks.runtimes.set(sender.name, senderRuntime(['participant-1'], 'jwt-1'));
    const send = vi.fn((): 'sent' => 'sent');
    const appendExternalMessageToActiveTurn = vi.fn(async () => 'appended');
    const target = record('deck_proj_w2');
    mocks.runtimes.set(target.name, { providerSessionId: 'provider-1', send, appendExternalMessageToActiveTurn });

    await dispatchSessionMessage(target, 'do the thing', {
      dispatchId: 'd3' as never, messageId: 'm3' as never, ...stamped(sender.name, target),
    } as never);

    expect(appendExternalMessageToActiveTurn).toHaveBeenCalledTimes(1);
    expect(appendExternalMessageToActiveTurn).toHaveBeenCalledWith(
      'do the thing',
      'm3',
      undefined,
      undefined,
      expect.objectContaining({
        sharedActor: expect.objectContaining({ effectiveActorRole: 'participant', actorUserId: 'participant-1' }),
        sharedMachineAuthority: 'jwt-1',
      }),
    );
  });

  it('hands a TRANSPORT target the stamp and the token, and queues when deliveryMode is explicitly queue', async () => {
    const sender = record('deck_proj_brain');
    mocks.sessions.set(sender.name, sender);
    mocks.runtimes.set(sender.name, senderRuntime(['participant-1'], 'jwt-1'));
    const send = vi.fn((): 'sent' => 'sent');
    const appendExternalMessageToActiveTurn = vi.fn(async () => 'appended');
    const target = record('deck_proj_w2');
    mocks.runtimes.set(target.name, { providerSessionId: 'provider-1', send, appendExternalMessageToActiveTurn });

    await dispatchSessionMessage(target, 'do the thing', {
      dispatchId: 'd4' as never, messageId: 'm4' as never, deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE, ...stamped(sender.name, target),
    } as never);

    expect(appendExternalMessageToActiveTurn).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    const metadata = (send.mock.calls[0] as unknown[])[4] as { sharedActor?: { effectiveActorRole: string; actorUserId: string }; sharedMachineAuthority?: string };
    expect(metadata.sharedActor).toMatchObject({ effectiveActorRole: 'participant', actorUserId: 'participant-1' });
    expect(metadata.sharedMachineAuthority).toBe('jwt-1');
  });

  it('routes /stop directly to stopSessionNow on the priority lane', async () => {
    const { stopSessionNow } = await import('../../src/daemon/command-handler.js');
    const target = record('deck_proj_w2');
    const result = await dispatchSessionMessage(target, ' /stop ', {
      dispatchId: 'd5' as never, messageId: 'm5' as never,
    } as never);
    expect(result).toBe('sent');
    expect(stopSessionNow).toHaveBeenCalledWith(target.name);
  });

  it('propagates ownerMachineAuthority across sibling transport and process dispatches on clean owner turns, never on participant turns', async () => {
    const brain = record('deck_proj_brain', { runtimeType: 'transport' });
    mocks.sessions.set(brain.name, brain);
    mocks.runtimes.set(brain.name, senderRuntime([], null, 'owner-jwt-1'));
    expect(readSenderOwnerMachineAuthority(brain.name)).toBe('owner-jwt-1');

    // Main brain -> same-tree worker w1 forwards ownerMachineAuthority without forcing sharedActor
    const worker = record('deck_proj_w1', { runtimeType: 'transport', parentSession: brain.name });
    mocks.sessions.set(worker.name, worker);
    const stampBrainToWorker = buildServerMemberSharedActorOption(
      { userId: 'owner', sessionName: brain.name, projectName: 'proj', projectRoot: '/repo' },
      brain, worker, 'msg-ow-1', 1000,
    );
    expect(stampBrainToWorker.sharedActor).toMatchObject({ effectiveActorRole: 'server-member' });
    expect(stampBrainToWorker.ownerMachineAuthority).toBe('owner-jwt-1');

    // Transport target append receives ownerMachineAuthority
    const appendExternalMessageToActiveTurn = vi.fn(async () => 'appended');
    const send = vi.fn((): 'sent' => 'sent');
    mocks.runtimes.set(worker.name, { providerSessionId: 'p-w1', send, appendExternalMessageToActiveTurn });
    await dispatchSessionMessage(worker, 'check status', {
      dispatchId: 'd-ow-1' as never, messageId: 'm-ow-1' as never, ...stampBrainToWorker,
    } as never);
    expect(appendExternalMessageToActiveTurn).toHaveBeenCalledWith(
      'check status',
      'm-ow-1',
      undefined,
      undefined,
      expect.objectContaining({ ownerMachineAuthority: 'owner-jwt-1' }),
    );

    // Transport target queue sends ownerMachineAuthority
    await dispatchSessionMessage(worker, 'queued check', {
      dispatchId: 'd-ow-2' as never, messageId: 'm-ow-2' as never, deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE, ...stampBrainToWorker,
    } as never);
    expect((send.mock.calls[0] as unknown[])[4]).toMatchObject({ ownerMachineAuthority: 'owner-jwt-1' });

    // Process target receives ownerMachineAuthority binding
    const procTarget = record('deck_proj_w4', { runtimeType: 'process', agentType: 'claude-code', parentSession: brain.name });
    mocks.sessions.set(procTarget.name, procTarget);
    await dispatchSessionMessage(procTarget, 'run proc task', {
      dispatchId: 'd-ow-3' as never, messageId: 'm-ow-3' as never, ...stampBrainToWorker,
    } as never);
    expect(readProcessSharedMachineAuthority(procTarget.name, { sessionInstanceId: procTarget.sessionInstanceId!, runtimeEpoch: procTarget.runtimeEpoch! }))
      .toEqual({ required: false, actorKind: 'owner', authority: 'owner-jwt-1' });

    // Participant turn never leaks ownerMachineAuthority (reset tree state to model a clean participant turn)
    clearProcessSharedMachineAuthoritiesForTests();
    mocks.runtimes.set(brain.name, senderRuntime(['participant-1'], 'part-jwt-1', 'owner-jwt-1'));
    expect(readSenderOwnerMachineAuthority(brain.name)).toBeNull();
    const partStamp = buildServerMemberSharedActorOption(
      { userId: 'owner', sessionName: brain.name, projectName: 'proj', projectRoot: '/repo' },
      brain, worker, 'msg-part', 1000,
    );
    expect(partStamp.sharedMachineAuthority).toBe('part-jwt-1');
    expect(partStamp.ownerMachineAuthority).toBeUndefined();
  });

  it('stamps external CLI /send with restricted non-owner authority and blocks Streamable HTTP execution_pool tools in restricted turns', async () => {
    const { dispatchHookSend } = await import('../../src/daemon/send-tool.js');
    const { createExecutionPoolMcpToolHandlers } = await import('../../src/daemon/execution-pool-mcp-tools.js');
    const { IMCODES_EXTERNAL_CLI_SENDER } = await import('../../shared/imcodes-send.js');

    const transportTarget = record('deck_proj_brain', { runtimeType: 'transport' });
    const processTarget = record('deck_proj_w1', { runtimeType: 'process', agentType: 'claude-code' });
    mocks.sessions.set(transportTarget.name, transportTarget);
    mocks.sessions.set(processTarget.name, processTarget);
    const transportSend = vi.fn((): 'sent' => 'sent');
    mocks.runtimes.set(transportTarget.name, { providerSessionId: 'p-brain', send: transportSend });

    const deps = {
      listSessions: () => [transportTarget, processTarget],
      getSession: (name: string) => mocks.sessions.get(name) as SessionRecord | undefined,
      dispatchMessage: dispatchSessionMessage,
      isDispatchEnabled: () => true,
      now: () => 1234,
    };

    // External CLI targeting transport session is no longer stamped as a synthetic participant turn
    const tRes = await dispatchHookSend({
      from: IMCODES_EXTERNAL_CLI_SENDER,
      targetRecords: [transportTarget],
      message: 'delayed wake check',
      senderRecord: null,
    }, deps);
    expect(tRes.delivered).toEqual([transportTarget.name]);
    const tMeta = transportSend.mock.calls[0]![4] as Record<string, unknown>;
    expect(tMeta.sharedActor).toBeUndefined();
    expect(tMeta.sharedMachineAuthority).toBeUndefined();
    expect(tMeta.ownerMachineAuthority).toBeUndefined();

    // Unregistered arbitrary `from: "cli"` targeting process session leaves authority absent (server decides)
    const pRes = await dispatchHookSend({
      from: 'cli',
      targetRecords: [processTarget],
      message: 'check build',
      senderRecord: null,
    }, deps);
    expect(pRes.delivered).toEqual([processTarget.name]);
    expect(readProcessSharedMachineAuthority(processTarget.name, {
      sessionInstanceId: processTarget.sessionInstanceId!,
      runtimeEpoch: processTarget.runtimeEpoch!,
    })).toEqual({ required: false, authority: null });
    expect(readSenderParticipantTurn(processTarget.name)).toBeNull();
    expect(readSenderOwnerMachineAuthority(processTarget.name)).toBeNull();

    // Streamable HTTP execution_pool handlers must reject restricted participant turns even without invokeDaemonTool
    const poolHandlers = createExecutionPoolMcpToolHandlers(
      {
        userId: 'owner',
        sessionName: 'deck_proj_brain',
        projectName: 'proj',
        namespace: { scope: 'personal', projectId: 'proj', userId: 'owner' },
        transport: 'streamable_http',
      },
      {
        isProjectBrain: () => true,
        participantTurnRequired: async () => true,
        getDefaults: () => ({} as never),
        setDefaults: () => ({} as never),
      },
    );
    expect(await poolHandlers.execution_pool_get()).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    expect(await poolHandlers.execution_pool_set({ concurrencyCap: 2 })).toMatchObject({ status: 'error', reason: 'scope_forbidden' });

    // Streamable HTTP verified participant turn allows device-local reads/writes while forbidding scope='account'
    let httpSaved = {
      backend: 'codex-sdk',
      model: 'gpt-6-luna',
      executionPools: {
        state: 'legacy_unconfigured',
        primaryDevelopmentPool: { configs: [], controls: { maxConcurrency: 10 } },
        economyTaskPool: { configs: [], controls: { maxConcurrency: 2 } },
      },
    } as never;
    const httpSetOpts: Array<{ scope?: string; auditSource?: { toolName: string; sourceSessionName: string; sourceProjectName: string } } | undefined> = [];
    const verifiedParticipantHandlers = createExecutionPoolMcpToolHandlers(
      {
        userId: 'owner',
        sessionName: 'deck_proj_brain',
        projectName: 'proj',
        namespace: { scope: 'personal', projectId: 'proj', userId: 'owner' },
        transport: 'streamable_http',
      },
      {
        isProjectBrain: () => true,
        resolveTurnAccess: async () => ({ kind: 'participant' }),
        getDefaults: () => httpSaved,
        setDefaults: (_c, mutate, opts) => {
          httpSetOpts.push(opts);
          httpSaved = mutate(httpSaved) as never;
          return httpSaved;
        },
      },
    );
    expect(await verifiedParticipantHandlers.execution_pool_get()).toMatchObject({ status: 'ok', writableScope: 'device' });
    expect(await verifiedParticipantHandlers.execution_pool_set({ concurrencyCap: 3 })).toMatchObject({
      status: 'ok',
      concurrencyCap: 3,
      scope: 'device',
      deviceOverrideEnabled: true,
    });
    expect(httpSetOpts.at(-1)).toEqual({
      scope: 'device',
      auditSource: { toolName: 'execution_pool_set', sourceSessionName: 'deck_proj_brain', sourceProjectName: 'proj' },
    });
    expect(await verifiedParticipantHandlers.execution_pool_set({ concurrencyCap: 4, scope: 'account' })).toMatchObject({
      status: 'ok',
      concurrencyCap: 4,
      scope: 'device',
      savedScope: 'device',
      deviceOverrideEnabled: true,
      writableScope: 'device',
      accountUpdateFailed: true,
      downgradedFromScope: 'account',
      accountUpdateFailureReason: SHARED_PARTICIPANT_ACCOUNT_DEFAULTS_FORBIDDEN_REASON,
      notice: expect.stringContaining('device-local override'),
    });
    expect(httpSetOpts.at(-1)).toEqual({
      scope: 'device',
      auditSource: { toolName: 'execution_pool_set', sourceSessionName: 'deck_proj_brain', sourceProjectName: 'proj' },
    });

    // Authenticated label caller uses canonical callerRecord.name when looking up participant turn permissions
    const workerSender = record('deck_proj_w2', { runtimeType: 'transport', label: 'LabeledWorker' });
    mocks.sessions.set(workerSender.name, workerSender);
    mocks.runtimes.set(workerSender.name, senderRuntime(['participant-label-1'], 'part-jwt-label'));
    const labelRes = await dispatchHookSend({
      from: 'LabeledWorker',
      targetRecords: [transportTarget],
      message: 'from label sender',
      senderRecord: workerSender,
    }, deps);
    expect(labelRes.delivered).toEqual([transportTarget.name]);
    const labelMeta = transportSend.mock.calls.at(-1)![4] as Record<string, unknown>;
    expect(labelMeta.sharedActor).toMatchObject({
      actorUserId: 'participant-label-1',
      effectiveActorRole: 'participant',
    });
    expect(labelMeta.sharedMachineAuthority).toBe('part-jwt-label');
    expect(labelMeta.ownerMachineAuthority).toBeUndefined();
  });

  it('preserves IMCODES_EXTERNAL_CLI_SENDER and hasHumanParticipant=false across agent-to-agent dispatch in owner+external-CLI mixed turns while locking real human mixes', async () => {
    const sender = record('deck_proj_w3', { runtimeType: 'process', agentType: 'claude-code' });
    const receiverProc = record('deck_proj_brain_recv', { runtimeType: 'process', agentType: 'claude-code' });
    const receiverTransport = record('deck_proj_transport_recv', { runtimeType: 'transport' });
    const transportSend = vi.fn((): 'sent' => 'sent');
    mocks.sessions.set(sender.name, sender);
    mocks.sessions.set(receiverProc.name, receiverProc);
    mocks.sessions.set(receiverTransport.name, receiverTransport);
    mocks.runtimes.set(receiverTransport.name, { providerSessionId: 'p-recv', send: transportSend });

    // Owner turn mixed with external CLI on process sender
    bindProcessSharedMachineActivity(
      sender.name,
      { sessionInstanceId: sender.sessionInstanceId!, runtimeEpoch: sender.runtimeEpoch! },
      {
        kind: SHARED_MACHINE_ACTIVITY_KIND.OWNER,
        ownerMachineAuthority: 'owner-jwt-mix',
        actorUserId: 'owner-1',
      },
    );
    bindProcessSharedMachineActivity(
      sender.name,
      { sessionInstanceId: sender.sessionInstanceId!, runtimeEpoch: sender.runtimeEpoch! },
      {
        kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT,
        actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
      },
    );

    expect(readSenderParticipantTurn(sender.name)).toEqual({
      actorUserId: AMBIGUOUS_PARTICIPANT_ACTOR,
      authority: null,
      hasHumanParticipant: false,
    });

    const stampedToTransport = buildServerMemberSharedActorOption(
      { userId: 'owner-1', sessionName: sender.name, projectName: 'proj', projectRoot: '/repo' },
      sender,
      receiverTransport,
      'msg-mix-1',
      1000,
    );
    expect(stampedToTransport.sharedActor?.effectiveActorRole).not.toBe('participant');
    await dispatchSessionMessage(receiverTransport, 'relay to transport', {
      dispatchId: 'd-mix-t' as never,
      messageId: 'm-mix-t' as never,
      ...stampedToTransport,
    } as never);
    const sentMeta = transportSend.mock.calls.at(-1)![4] as Record<string, unknown>;
    expect((sentMeta.sharedActor as { effectiveActorRole?: string } | undefined)?.effectiveActorRole).not.toBe('participant');

    const stampedToProc = buildServerMemberSharedActorOption(
      { userId: 'owner-1', sessionName: sender.name, projectName: 'proj', projectRoot: '/repo' },
      sender,
      receiverProc,
      'msg-mix-2',
      1001,
    );
    expect(stampedToProc.sharedActor?.effectiveActorRole).not.toBe('participant');
    await dispatchSessionMessage(receiverProc, 'relay to process', {
      dispatchId: 'd-mix-p' as never,
      messageId: 'm-mix-p' as never,
      ...stampedToProc,
    } as never);
    expect(readSenderParticipantTurn(receiverProc.name)).toBeNull();

    // Contrast: mixing a real human collaborator with external CLI must fail closed with ambiguous 'participant' and hasHumanParticipant=true
    const humanSender = record('deck_proj_w4', { runtimeType: 'process', agentType: 'claude-code' });
    const humanReceiver = record('deck_proj_human_recv', { runtimeType: 'process', agentType: 'claude-code' });
    mocks.sessions.set(humanSender.name, humanSender);
    mocks.sessions.set(humanReceiver.name, humanReceiver);
    bindProcessSharedMachineActivity(
      humanSender.name,
      { sessionInstanceId: humanSender.sessionInstanceId!, runtimeEpoch: humanSender.runtimeEpoch! },
      {
        kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT,
        actorUserId: 'human-collab-1',
        authority: 'human-jwt-1',
      },
    );
    bindProcessSharedMachineActivity(
      humanSender.name,
      { sessionInstanceId: humanSender.sessionInstanceId!, runtimeEpoch: humanSender.runtimeEpoch! },
      {
        kind: SHARED_MACHINE_ACTIVITY_KIND.PARTICIPANT,
        actorUserId: IMCODES_EXTERNAL_CLI_SENDER,
      },
    );
    expect(readSenderParticipantTurn(humanSender.name)).toEqual({
      actorUserId: AMBIGUOUS_PARTICIPANT_ACTOR,
      authority: null,
    });
    const stampedHumanMix = buildServerMemberSharedActorOption(
      { userId: 'owner-1', sessionName: humanSender.name, projectName: 'proj', projectRoot: '/repo' },
      humanSender,
      humanReceiver,
      'msg-human-mix',
      1002,
    );
    expect(stampedHumanMix.sharedActor).toMatchObject({
      actorUserId: 'participant',
      effectiveActorRole: 'participant',
    });
    await dispatchSessionMessage(humanReceiver, 'relay human mix', {
      dispatchId: 'd-mix-h' as never,
      messageId: 'm-mix-h' as never,
      ...stampedHumanMix,
    } as never);
    expect(readSenderParticipantTurn(humanReceiver.name)).toEqual({
      actorUserId: AMBIGUOUS_PARTICIPANT_ACTOR,
      authority: null,
    });
  });

  it('never copies ownerMachineAuthority across distinct root trees while preserving same-tree owner and cross-tree participant propagation', async () => {
    const { dispatchSendMessage } = await import('../../src/daemon/send-tool.js');
    const studioBrain = record('deck_video_studio_brain', { projectName: 'video_studio', role: 'brain' });
    const studioSub = record('deck_sub_studio_w1', { projectName: 'video_studio', role: 'w1', parentSession: studioBrain.name });
    const cdBrain = record('deck_cd_brain', { projectName: 'cd', role: 'brain' });
    mocks.sessions.set(studioBrain.name, studioBrain);
    mocks.sessions.set(studioSub.name, studioSub);
    mocks.sessions.set(cdBrain.name, cdBrain);

    const cdSend = vi.fn((): 'sent' => 'sent');
    const subSend = vi.fn((): 'sent' => 'sent');
    mocks.runtimes.set(studioBrain.name, senderRuntime([], null, 'trg_studio_owner'));
    mocks.runtimes.set(cdBrain.name, { providerSessionId: 'p-cd', send: cdSend });
    mocks.runtimes.set(studioSub.name, { providerSessionId: 'p-sub', send: subSend });

    // Cross-tree owner stamp omits ownerMachineAuthority
    const crossTreeStamp = buildServerMemberSharedActorOption(
      { userId: 'owner-1', sessionName: studioBrain.name, projectName: 'video_studio', projectRoot: '/video' },
      studioBrain,
      cdBrain,
      'msg-cross-owner',
      2000,
    );
    expect(crossTreeStamp.ownerMachineAuthority).toBeUndefined();

    // Same-tree owner stamp preserves ownerMachineAuthority
    const sameTreeStamp = buildServerMemberSharedActorOption(
      { userId: 'owner-1', sessionName: studioBrain.name, projectName: 'video_studio', projectRoot: '/video' },
      studioBrain,
      studioSub,
      'msg-same-owner',
      2001,
    );
    expect(sameTreeStamp.ownerMachineAuthority).toBe('trg_studio_owner');

    // dispatchSendMessage internalOwnerMachineAuthority is also blocked across trees and allowed within the same tree
    await dispatchSendMessage(
      { userId: 'owner-1', sessionName: studioBrain.name, projectName: 'video_studio', projectRoot: '/video' },
      { target: cdBrain.name, message: 'cross tree ping', force: true, internalOwnerMachineAuthority: 'trg_studio_owner' },
      {
        listSessions: () => [studioBrain, studioSub, cdBrain],
        getSession: (name: string) => mocks.sessions.get(name) as SessionRecord | undefined,
        dispatchMessage: dispatchSessionMessage,
        isDispatchEnabled: () => true,
        now: () => 2002,
      },
    );
    expect(cdSend).toHaveBeenCalledTimes(1);
    const cdMeta = cdSend.mock.calls.at(-1)![4] as Record<string, unknown>;
    expect(cdMeta.ownerMachineAuthority).toBeUndefined();

    await dispatchSendMessage(
      { userId: 'owner-1', sessionName: studioBrain.name, projectName: 'video_studio', projectRoot: '/video' },
      { target: studioSub.name, message: 'same tree ping', internalOwnerMachineAuthority: 'trg_studio_owner' },
      {
        listSessions: () => [studioBrain, studioSub, cdBrain],
        getSession: (name: string) => mocks.sessions.get(name) as SessionRecord | undefined,
        dispatchMessage: dispatchSessionMessage,
        isDispatchEnabled: () => true,
        now: () => 2003,
      },
    );
    expect(subSend).toHaveBeenCalledTimes(1);
    const subMeta = subSend.mock.calls.at(-1)![4] as Record<string, unknown>;
    expect(subMeta.ownerMachineAuthority).toBe('trg_studio_owner');

    // Cross-tree real-human participant turn MUST still propagate participant scope and token
    mocks.runtimes.set(studioBrain.name, senderRuntime(['human-collab-x'], 'trg_part_cross', 'trg_studio_owner'));
    const crossPartStamp = buildServerMemberSharedActorOption(
      { userId: 'owner-1', sessionName: studioBrain.name, projectName: 'video_studio', projectRoot: '/video' },
      studioBrain,
      cdBrain,
      'msg-cross-part',
      2004,
    );
    expect(crossPartStamp.sharedActor).toMatchObject({
      actorUserId: 'human-collab-x',
      effectiveActorRole: 'participant',
    });
    expect(crossPartStamp.sharedMachineAuthority).toBe('trg_part_cross');
    expect(crossPartStamp.ownerMachineAuthority).toBeUndefined();
  });
});
