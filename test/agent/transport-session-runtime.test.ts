import { putTaskPairFixture } from '../helpers/task-pair-fixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import type { ProviderError, ProviderStatusUpdate, ProviderUsageUpdate, ToolCallEvent, TransportProvider } from '../../src/agent/transport-provider.js';
import { PROVIDER_CANCEL_ORIGINS, PROVIDER_ERROR_CODES } from '../../src/agent/transport-provider.js';
import {
  TRANSPORT_AUTO_COMPACT_CONTEXT_RATIO,
  TransportSessionRuntime,
  detectMissedAskQuestionTurn,
} from '../../src/agent/transport-session-runtime.js';
import type { MemorySearchResult } from '../../src/context/memory-search.js';
import { resetAllSummarySyncHistories } from '../../src/context/summary-sync-history.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';
import { SESSION_CONTROL_METADATA_COMMAND_FIELD } from '../../shared/session-control-commands.js';
import { ASK_CANCEL_OUTCOMES } from '../../shared/ask-answer.js';
import { PendingQuestionRegistry } from '../../src/agent/pending-question-registry.js';
import { CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE } from '../../shared/cron-types.js';
import { BRAIN_PAIRS_SUPERVISED_WORK } from '../../src/daemon/supervision-prompts.js';
import { TASK_PAIR_BRAIN_CONTRACT_ID } from '../../shared/task-pair.js';
import { MEMORY_MCP_PROVIDER_IDS } from '../../shared/memory-ws.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import { MEMORY_MCP_ENV_KEYS as E } from '../../shared/memory-mcp-env.js';
import { IMCODES_SESSION_ENV } from '../../shared/imcodes-send.js';
import { IMCODES_AUTOMATIC_COMPACTION_ENABLED } from '../../shared/automatic-compaction.js';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import { SDK_SUBAGENT_WAKE_CLIENT_MESSAGE_PREFIX } from '../../shared/sdk-subagent-status.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import { AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES, AGENT_DELEGATION_NOTIFICATION_RESULTS } from '../../shared/agent-delegation.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import {
  clearProcessSharedMachineAuthoritiesForTests,
  isRootTreeTurnBusy,
  reserveRootTreeTurn,
} from '../../src/daemon/shared-machine-authority-context.js';
import {
  clearAllResend,
  drainResend,
  enqueueResend,
  getResendEntries,
  hasPendingCollabQueueDelivery,
  setCollabResendLifecycleHooks,
} from '../../src/daemon/transport-resend-queue.js';
import { deliverTransportResendEntry } from '../../src/agent/transport-resend-delivery.js';
import { preserveTransportRuntimeQueuesToResend } from '../../src/daemon/transport-resend-preservation.js';

const timelineEmitterEmitMock = vi.hoisted(() => vi.fn());
const searchLocalMemorySemanticMock = vi.hoisted(() => vi.fn());
const collectRecentSummarySyncCandidatesMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: timelineEmitterEmitMock },
}));

vi.mock('../../src/context/memory-search.js', () => ({
  searchLocalMemory: vi.fn(),
  searchLocalMemorySemantic: searchLocalMemorySemanticMock,
}));

vi.mock('../../src/context/summary-sync.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/context/summary-sync.js')>();
  return {
    ...original,
    collectRecentSummarySyncCandidates: collectRecentSummarySyncCandidatesMock,
  };
});

function makeProvider(): TransportProvider {
  return {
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
    connect: vi.fn(),
    disconnect: vi.fn(),
    send: vi.fn(),
    cancel: vi.fn(),
    createSession: vi.fn().mockResolvedValue('provider-session-1'),
    endSession: vi.fn(),
    onDelta: (_callback: (sessionId: string, delta: MessageDelta) => void) => () => undefined,
    onComplete: (_callback: (sessionId: string, message: AgentMessage) => void) => () => undefined,
    onError: (_callback: (sessionId: string, error: ProviderError) => void) => () => undefined,
    onApprovalRequest: (_callback) => undefined,
    onStatus: (_callback: (sessionId: string, status: ProviderStatusUpdate) => void) => () => undefined,
    onUsage: (_callback: (sessionId: string, update: ProviderUsageUpdate) => void) => () => undefined,
    onToolCall: (_callback: (sessionId: string, toolCall: ToolCallEvent) => void) => () => undefined,
    respondApproval: vi.fn().mockResolvedValue(undefined),
  } as TransportProvider;
}

async function waitForProviderSend(provider: TransportProvider): Promise<void> {
  const send = provider.send as ReturnType<typeof vi.fn>;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (send.mock.calls.length > 0) return;
  }
  expect(send).toHaveBeenCalled();
}

describe('TransportSessionRuntime memory provenance', () => {
  beforeEach(() => {
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    timelineEmitterEmitMock.mockReset();
    searchLocalMemorySemanticMock.mockReset();
    collectRecentSummarySyncCandidatesMock.mockReset();
    collectRecentSummarySyncCandidatesMock.mockResolvedValue([]);
  });

  afterEach(() => {
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    timelineEmitterEmitMock.mockReset();
    searchLocalMemorySemanticMock.mockReset();
    collectRecentSummarySyncCandidatesMock.mockReset();
  });

  it.each([...MEMORY_MCP_PROVIDER_IDS, AGY_SDK_PROVIDER_ID])('binds fresh and restored %s sessions at the common SDK entry point', async (providerId) => {
    for (const resumeId of [undefined, 'opaque-native-resume']) {
      const provider = makeProvider();
      provider.id = providerId;
      const config = {
        sessionName: 'deck_sdk_identity_brain', sessionInstanceId: 'instance-test', runtimeEpoch: 'epoch-test',
        resumeId, serverId: 'server-test', projectName: 'sdk_identity', cwd: process.cwd(),
        contextNamespace: { scope: 'user_private' as const, userId: 'owner-test', projectId: 'project-test' },
        env: { SDK_TEST_FLAG: 'preserved' },
      };
      const runtime = new TransportSessionRuntime(provider, config.sessionName);
      try {
        await runtime.initialize(config);
        expect(provider.createSession).toHaveBeenCalledWith(expect.objectContaining({ resumeId, env: expect.objectContaining({
          [IMCODES_SESSION_ENV]: config.sessionName, [E.SESSION_NAME]: config.sessionName,
          [E.SESSION_INSTANCE_ID]: config.sessionInstanceId, [E.RUNTIME_EPOCH]: config.runtimeEpoch,
          [E.SERVER_ID]: config.serverId, [E.PROVIDER_ID]: providerId,
          [E.NAMESPACE]: JSON.stringify(config.contextNamespace), SDK_TEST_FLAG: 'preserved',
        }) }));
        expect(config.env).toEqual({ SDK_TEST_FLAG: 'preserved' });
      } finally { await runtime.kill(); }
    }
  });

  it('invalidates transport contract registrations only for actual model/identity/compaction lifecycle changes', async () => {
    const provider=makeProvider();const refresh=vi.fn(); provider.refreshSessionSystemText=refresh;
    provider.setSessionAgentId=vi.fn();provider.applySessionModel=vi.fn().mockResolvedValue('live');
    const runtime=new TransportSessionRuntime(provider,'deck_contract_lifecycle');
    try {
      await runtime.initialize({sessionKey:'deck_contract_lifecycle',agentId:'a'});
      runtime.setAgentId('a');expect(refresh).not.toHaveBeenCalled();
      runtime.setAgentId('b');expect(refresh).toHaveBeenCalledTimes(1);
      runtime.setAgentId('b');expect(refresh).toHaveBeenCalledTimes(1);
      await runtime.applyAgentId('c');expect(refresh).toHaveBeenCalledTimes(2);
      await runtime.applyAgentId('c');expect(refresh).toHaveBeenCalledTimes(2);
      vi.mocked(provider.applySessionModel!).mockRejectedValueOnce(new Error('rejected'));
      await expect(runtime.applyAgentId('bad')).rejects.toThrow('rejected');expect(refresh).toHaveBeenCalledTimes(2);
      runtime.refreshIdentityPrompt();expect(refresh).toHaveBeenCalledTimes(3);
    } finally {await runtime.kill();}
  });
  it('keeps AG assembled full contracts stable across ordinary turns and checks native compaction before assembly', async () => {
    const provider=makeProvider();provider.id=AGY_SDK_PROVIDER_ID;provider.refreshSessionSystemText=vi.fn();
    let compact=false;provider.checkSessionCompaction=vi.fn(async()=>{const value=compact;compact=false;return value;});
    let complete: ((id:string,message:AgentMessage)=>void)|undefined;
    provider.onComplete=cb=>{complete=cb;return ()=>undefined;};
    const runtime=new TransportSessionRuntime(provider,'deck_ag_contract');
    try {
      await runtime.initialize({sessionKey:'deck_ag_contract',systemPrompt:'Full original system',agentId:'a'});
      runtime.setSessionIdentity('deck_ag_contract','Brain','brain');
      let n=0;
      const next=async(register=false)=>{
        n++;vi.mocked(provider.send).mockClear();
        runtime.send(`ordinary-${n}`,`id-${n}`,undefined,undefined,register?{registeredSystemContract:{contractId:'dynamic',signature:'v1',body:'ORIGINAL DYNAMIC CONTRACT'}}:undefined);
        await waitForProviderSend(provider);
        const payload=vi.mocked(provider.send).mock.calls[0][1] as any;
        complete?.('provider-session-1',{id:`done-${n}`,sessionId:'provider-session-1',kind:'text',role:'assistant',content:'ok',timestamp:Date.now(),status:'complete'});
        await vi.waitFor(()=>expect(runtime.getStatus()).toBe('idle'));
        return payload.sessionSystemText;
      };
      const first=await next(true);expect(first).toContain('ORIGINAL DYNAMIC CONTRACT');
      expect(await next()).toBe(first);expect(await next()).toBe(first);
      const before=vi.mocked(provider.refreshSessionSystemText!).mock.calls.length;
      compact=true;expect(await next()).toBe(first);expect(provider.refreshSessionSystemText).toHaveBeenCalledTimes(before+1);
      runtime.setAgentId('b');expect(await next()).toBe(first);
      expect(provider.checkSessionCompaction).toHaveBeenCalledTimes(5);
      for (const extra of [{},{fresh:true},{fresh:true,startupMemoryAlreadyInjected:false},{startupMemoryAlreadyInjected:true},{runtimeEpoch:"new-native-runtime"}]) {
        await runtime.initialize({sessionKey:'deck_ag_contract',systemPrompt:'Full original system',agentId:'b',...extra});
        expect(await next()).toBe(first);expect(await next()).toBe(first);
      }
      // Updating/withdrawing a logical registration must survive the same
      // initialize path, without resurrecting old bodies or leaking owners.
      vi.mocked(provider.send).mockClear();
      runtime.send('withdraw', 'withdraw-id',undefined,undefined,{registeredSystemContract:{contractId:'dynamic',signature:'revoked',body:''}});
      await waitForProviderSend(provider);
      complete?.('provider-session-1',{id:'withdraw-done',sessionId:'provider-session-1',kind:'text',role:'assistant',content:'ok',timestamp:Date.now(),status:'complete'});
      await vi.waitFor(()=>expect(runtime.getStatus()).toBe('idle'));
      await runtime.initialize({sessionKey:'deck_ag_contract',systemPrompt:'Full original system',agentId:'b'});
      expect(await next()).not.toContain('ORIGINAL DYNAMIC CONTRACT');
      await next(true);
      await runtime.initialize({sessionKey:'deck_ag_contract',sessionInstanceId:'different-owner',systemPrompt:'Full original system',agentId:'b'});
      expect(await next()).not.toContain('ORIGINAL DYNAMIC CONTRACT');
      for (const owner of [{serverId:'server-b'},{contextNamespace:{scope:'project' as const,userId:'another-user',projectId:'another-project'}}]) {
        await next(true);await runtime.initialize({sessionKey:'deck_ag_contract',systemPrompt:'Full original system',agentId:'b',...owner});
        expect((runtime as any)._agyRegisteredSystemContracts.size).toBe(0);
      }
      await runtime.initialize({sessionKey:'deck_ag_contract',systemPrompt:'Full original system',agentId:'b'});
      await next(true);runtime.setSessionIdentity('deck_other_owner',null);
      expect(await next()).not.toContain('ORIGINAL DYNAMIC CONTRACT');
    } finally {await runtime.kill();}
  });

  describe('automatic compaction', () => {
    // The policy is permanently disabled; the env override must not re-enable it.
    beforeEach(() => { vi.stubEnv('IMCODES_TRANSPORT_AUTO_COMPACT_RATIO', '0.75'); });
    afterEach(() => { vi.unstubAllEnvs(); });

    const turnDone = (id: string, used: number, window = 258_400): AgentMessage => ({
      id,
      sessionId: 'provider-session-1',
      kind: 'text',
      role: 'assistant',
      content: 'done',
      timestamp: Date.now(),
      status: 'complete',
      metadata: { usage: { input_tokens: 2_000, cache_read_input_tokens: used - 2_000, output_tokens: 30, model_context_window: window } },
    });
    const sentTexts = (provider: TransportProvider): string[] => (provider.send as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => JSON.stringify(call[1]));

    async function setup(reasserts: boolean | undefined) {
      let complete: ((sessionId: string, message: AgentMessage) => void) | undefined;
      let onError: ((sessionId: string, err: { code: string; message: string; recoverable: boolean }) => void) | undefined;
      const provider = makeProvider();
      provider.capabilities.compact = {
        execution: 'sdk-rpc',
        verified: true,
        completion: 'provider-event',
        cancellation: 'local-cancel',
        ...(reasserts === undefined ? {} : { reassertsSessionSystemText: reasserts }),
      };
      provider.refreshSessionSystemText = vi.fn();
      provider.onComplete = (callback) => {
        complete = callback;
        return () => undefined;
      };
      provider.onError = (callback) => {
        onError = callback;
        return () => undefined;
      };
      provider.onStatus = (callback) => {
        (provider as unknown as { __status?: typeof callback }).__status = callback;
        return () => undefined;
      };
      const runtime = new TransportSessionRuntime(provider, 'deck_auto_compact');
      await runtime.initialize({ sessionKey: 'deck_auto_compact', identityPrompt: 'identity survives compaction' });
      return {
        provider,
        runtime,
        complete: (m: AgentMessage) => complete?.('provider-session-1', m),
        fail: (err: { code: string; message: string; recoverable: boolean }) => onError?.('provider-session-1', err),
      };
    }

    it('never auto-compacts a nearly full context, even when the env override is set', async () => {
      expect(IMCODES_AUTOMATIC_COMPACTION_ENABLED).toBe(false);
      const { provider, runtime, complete } = await setup(true);
      runtime.send('keep going', 'work-1');
      await waitForProviderSend(provider);
      complete(turnDone('turn-1', 214_355));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sentTexts(provider)).toHaveLength(1);
    });

    it('re-injects after an untagged /compact completion, as Claude\'s slash command gives', async () => {
      const { provider, runtime, complete } = await setup(true);
      runtime.send('/compact', 'compact-1');
      await waitForProviderSend(provider);
      complete({ ...turnDone('compact-1-done', 40_000), metadata: {} });
      expect(provider.refreshSessionSystemText).toHaveBeenCalledWith('provider-session-1');
    });

    it('re-injects after a compaction the provider did on its own mid-turn', async () => {
      const { provider, runtime, complete } = await setup(true);
      runtime.send('long task', 'work-1');
      await waitForProviderSend(provider);
      expect(provider.refreshSessionSystemText).not.toHaveBeenCalled();
      (provider as unknown as { __status?: (sid: string, update: ProviderStatusUpdate) => void }).__status?.('provider-session-1', { status: 'compacting' });
      complete(turnDone('turn-1', 60_000));
      expect(provider.refreshSessionSystemText).toHaveBeenCalledWith('provider-session-1');
    });

    it('does not leak compacting observation into the next normal turn after cancel or error', async () => {
      const { provider, runtime, complete, fail } = await setup(true);
      try {
        // Turn A observes compacting, then fails with onError (e.g. child exit / turn error).
        runtime.send('turn A', 'work-err');
        await waitForProviderSend(provider);
        (provider as unknown as { __status?: (sid: string, update: ProviderStatusUpdate) => void }).__status?.('provider-session-1', { status: 'compacting' });
        fail({ code: PROVIDER_ERROR_CODES.PROVIDER_ERROR, message: 'child exited', recoverable: true });

        // Turn B completes normally without compaction: must NOT trigger reinjectAfterCompaction.
        runtime.send('turn B', 'work-ok');
        await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2), { timeout: 2_000 });
        complete(turnDone('turn-b', 10_000));
        await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'), { timeout: 2_000 });
        expect(provider.refreshSessionSystemText).not.toHaveBeenCalled();

        // Turn C observes compacting, is locally cancelled while Turn D starts; Turn D normal completion must stay clean.
        runtime.send('turn C', 'work-cancel');
        await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(3), { timeout: 2_000 });
        (provider as unknown as { __status?: (sid: string, update: ProviderStatusUpdate) => void }).__status?.('provider-session-1', { status: 'compacting' });
        await runtime.cancel();

        runtime.send('turn D', 'work-d');
        await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(4), { timeout: 2_000 });
        complete(turnDone('turn-d', 10_000));
        await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'), { timeout: 2_000 });
        expect(provider.refreshSessionSystemText).not.toHaveBeenCalled();

        // Turn E observes explicit compactionOutcome: 'failed', then completes normally -> must NOT refresh.
        runtime.send('turn E', 'work-e');
        await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(5), { timeout: 2_000 });
        const statusFn = (provider as unknown as { __status?: (sid: string, update: ProviderStatusUpdate) => void }).__status;
        statusFn?.('provider-session-1', { status: 'compacting' });
        statusFn?.('provider-session-1', { status: null, label: null, compactionOutcome: 'failed' });
        complete(turnDone('turn-e', 10_000));
        await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'), { timeout: 2_000 });
        expect(provider.refreshSessionSystemText).not.toHaveBeenCalled();

        // Turn F observes explicit compactionOutcome: 'committed', then errors -> runtime caches STILL invalidate.
        runtime.send('turn F', 'work-f');
        await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(6), { timeout: 2_000 });
        statusFn?.('provider-session-1', { status: 'compacting' });
        statusFn?.('provider-session-1', { status: null, label: null, compactionOutcome: 'committed' });
        fail({ code: PROVIDER_ERROR_CODES.PROVIDER_ERROR, message: 'post-compact failure', recoverable: true });
        expect(provider.refreshSessionSystemText).toHaveBeenCalledTimes(1);
      } finally {
        await runtime.kill();
      }
    });

    it('uses the model\'s known window when the provider reports none, as Claude does', async () => {
      const { resolveContextWindow } = await import('../../src/util/model-context.js');
      const window = resolveContextWindow(undefined, 'claude-sonnet-4-6');
      const { provider, runtime, complete } = await setup(true);
      runtime.send('keep going', 'work-1');
      await waitForProviderSend(provider);
      const done = turnDone('turn-1', Math.ceil(window * 0.8));
      const usage = { ...(done.metadata!.usage as Record<string, unknown>) };
      delete usage.model_context_window;
      complete({ ...done, metadata: { usage, model: 'claude-sonnet-4-6' } });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sentTexts(provider)).toHaveLength(1);
    });

    it('leaves a context below the threshold alone', async () => {
      const { provider, runtime, complete } = await setup(true);
      runtime.send('keep going', 'work-1');
      await waitForProviderSend(provider);
      complete(turnDone('turn-1', 120_000));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sentTexts(provider)).toHaveLength(1);
    });

    it('is off by default: the default ratio is unreachable and a nearly full window is left alone', async () => {
      expect(TRANSPORT_AUTO_COMPACT_CONTEXT_RATIO).toBeGreaterThan(1);
      vi.unstubAllEnvs();
      const { provider, runtime, complete } = await setup(true);
      runtime.send('keep going', 'work-1');
      await waitForProviderSend(provider);
      complete(turnDone('turn-1', Math.floor(258_400 * 0.98)));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sentTexts(provider)).toHaveLength(1);
    });

    it('does not compact at 75% even when the env override attempts to re-enable it', async () => {
      const { provider, runtime, complete } = await setup(true);
      runtime.send('keep going', 'work-1');
      await waitForProviderSend(provider);
      complete(turnDone('turn-1', Math.floor(258_400 * 0.72)));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sentTexts(provider)).toHaveLength(1);
    });

    it('does not auto-compact slash-command providers', async () => {
      const { provider, runtime, complete } = await setup(true);
      provider.capabilities.compact = { ...provider.capabilities.compact!, execution: 'slash-command', providerCommand: '/compact' };
      runtime.send('keep going', 'work-1');
      await waitForProviderSend(provider);
      complete(turnDone('turn-1', 190_000, 200_000));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sentTexts(provider)).toHaveLength(1);
    });

    it('never compacts on its own a provider that does not re-send the identity afterwards', async () => {
      const { provider, runtime, complete } = await setup(undefined);
      runtime.send('keep going', 'work-1');
      await waitForProviderSend(provider);
      complete(turnDone('turn-1', 250_000));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sentTexts(provider)).toHaveLength(1);
    });
  });

  it('invalidates provider-stable system text after a compact completion', async () => {
    let complete: ((sessionId: string, message: AgentMessage) => void) | undefined;
    const provider = makeProvider();
    provider.refreshSessionSystemText = vi.fn();
    provider.onComplete = (callback) => {
      complete = callback;
      return () => undefined;
    };
    const runtime = new TransportSessionRuntime(provider, 'deck_compact_identity');
    await runtime.initialize({
      sessionKey: 'deck_compact_identity',
      identityPrompt: 'session identity must return after compact',
    });

    runtime.send('/compact', 'compact-1');
    await waitForProviderSend(provider);
    const compactPayload = (provider.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[1];
    expect(compactPayload?.userMessage).toBe('/compact');
    expect(compactPayload?.assembledMessage).toBe('/compact');
    expect(compactPayload?.messagePreamble).toBeUndefined();
    expect(compactPayload?.memoryRecall).toBeUndefined();
    expect(compactPayload?.sessionSystemText).toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
    expect(compactPayload?.sessionSystemText).toContain('session identity must return after compact');
    complete?.('provider-session-1', {
      id: 'compact-done',
      sessionId: 'provider-session-1',
      kind: 'text',
      role: 'assistant',
      content: 'compacted',
      timestamp: Date.now(),
      status: 'complete',
      metadata: { [SESSION_CONTROL_METADATA_COMMAND_FIELD]: 'compact' },
    });

    expect(provider.refreshSessionSystemText).toHaveBeenCalledOnce();
    expect(provider.refreshSessionSystemText).toHaveBeenCalledWith('provider-session-1');

    runtime.send('continue', 'after-compact-1');
    const send = provider.send as ReturnType<typeof vi.fn>;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && send.mock.calls.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(send.mock.calls[1]?.[1]?.sessionSystemText).toContain('session identity must return after compact');
  });

  it('registers a dynamic cron system contract once per provider thread', async () => {
    let complete: ((sessionId: string, message: AgentMessage) => void) | undefined;
    const provider = makeProvider();
    provider.onComplete = (callback) => {
      complete = callback;
      return () => undefined;
    };
    const runtime = new TransportSessionRuntime(provider, 'deck_cron_contract');
    await runtime.initialize({ sessionKey: 'deck_cron_contract' });
    const registeredSystemContract = {
      contractId: 'supervision_cron_control_v1',
      signature: 'cron-body-v1',
      body: '{"contractId":"supervision_cron_control_v1","authoritative":{"taskBody":"inspect progress"}}',
    };

    runtime.send('cron-ref-1', 'cron-1', undefined, undefined, { registeredSystemContract });
    await waitForProviderSend(provider);
    expect((provider.send as ReturnType<typeof vi.fn>).mock.calls[0][1].systemText)
      .toContain('"taskBody":"inspect progress"');

    complete?.('provider-session-1', {
      id: 'done-1', sessionId: 'provider-session-1', kind: 'text', role: 'assistant',
      content: 'done', timestamp: Date.now(), status: 'complete',
    });
    await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));
    (provider.send as ReturnType<typeof vi.fn>).mockClear();

    runtime.send('cron-ref-2', 'cron-2', undefined, undefined, { registeredSystemContract });
    await waitForProviderSend(provider);
    const secondPayload = (provider.send as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(secondPayload.userMessage).toBe('cron-ref-2');
    expect(secondPayload.systemText).not.toContain('inspect progress');
  });

  // The Brain delegation contract is chosen from the session's LIVE supervision
  // mode on every turn. A Brain whose supervision is off must never be handed the
  // automatic task route, and the by-reference shortcut must never let one
  // variant's registration stand in for the other after the mode changes.
  describe('Brain delegation contract follows the live supervision mode', () => {
    // These sessions have no project record, so with no explicit engine
    // choice they would resolve `off` (owner decision, 2026-09-26: pairs is
    // no longer a zero-config default). This block exercises the pairs
    // contract shape specifically, so it opts in via the env override --
    // the same pattern the sibling task-pairs test files use.
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    beforeEach(() => {
      process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    });
    afterEach(() => {
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    });

    async function brainRuntime(sessionName: string) {
      let complete: ((sessionId: string, message: AgentMessage) => void) | undefined;
      const provider = makeProvider();
      const refreshSessionSystemText = vi.fn();
      provider.refreshSessionSystemText = refreshSessionSystemText;
      provider.onComplete = (callback) => {
        complete = callback;
        return () => undefined;
      };
      const runtime = new TransportSessionRuntime(provider, sessionName);
      await runtime.initialize({ sessionKey: sessionName });
      runtime.setSessionIdentity(sessionName, 'Brain', 'brain');
      const send = provider.send as ReturnType<typeof vi.fn>;
      let turn = 0;
      const nextTurnText = async (): Promise<string> => {
        turn += 1;
        send.mockClear();
        runtime.send(`turn-${turn}`, `turn-${turn}`);
        await waitForProviderSend(provider);
        const text = String(send.mock.calls[0]?.[1]?.systemText ?? '');
        complete?.('provider-session-1', {
          id: `done-${turn}`, sessionId: 'provider-session-1', kind: 'text', role: 'assistant',
          content: 'done', timestamp: Date.now(), status: 'complete',
        });
        await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));
        return text;
      };
      return { runtime, nextTurnText, refreshSessionSystemText };
    }

    const OFF_BODY = '"automaticSupervision":false';
    const ON_BODY = '"automaticSupervision":true';
    // The env override above opts these Brains into `pairs`, so they carry
    // the pairs Brain contract (never a supervision_* one).
    const FULL = `"contractId":"${TASK_PAIR_BRAIN_CONTRACT_ID}"`;
    const REF = `"contractRef":"${TASK_PAIR_BRAIN_CONTRACT_ID}"`;
    // The pairs engine no longer advertises the retired send_message-only
    // route. Supervised Brain turns must carry the structured pair_create
    // route instead.
    const ON_DUTY = BRAIN_PAIRS_SUPERVISED_WORK.newWork;

    it('re-reads the mode every turn and re-registers the full body whenever the variant changes', async () => {
      const { runtime, nextTurnText } = await brainRuntime('deck_mode_switch_brain');
      let mode: 'off' | 'supervised_audit' = 'off';
      runtime.setSupervisionSnapshotResolver(() => ({ mode }));

      const offFirst = await nextTurnText();
      expect(offFirst).toContain(FULL);
      expect(offFirst).toContain(OFF_BODY);
      expect(offFirst).not.toContain(ON_DUTY);

      const offAgain = await nextTurnText();
      expect(offAgain, 'the same variant re-asserts by reference').toContain(REF);
      expect(offAgain).not.toContain(FULL);
      expect(offAgain).toContain(OFF_BODY);

      mode = 'supervised_audit';
      const onFirst = await nextTurnText();
      expect(onFirst, 'an off registration must not satisfy the on variant').toContain(FULL);
      expect(onFirst).toContain(ON_BODY);
      expect(onFirst).toContain(ON_DUTY);

      mode = 'off';
      const offAfterOn = await nextTurnText();
      expect(offAfterOn, 'turning supervision off re-registers the manual-only body').toContain(FULL);
      expect(offAfterOn).toContain(OFF_BODY);
      expect(offAfterOn).not.toContain(ON_DUTY);
      expect(offAfterOn).not.toMatch(/supervision_[a-z_]+_v\d/);
    });

    it('defaults audit mode to ON when unset or unreadable while keeping explicit unknown modes OFF', async () => {
      const unresolved = await brainRuntime('deck_mode_unresolved_brain');
      const noResolver = await unresolved.nextTurnText();
      expect(noResolver).toContain(ON_BODY);
      expect(noResolver).not.toContain('task_assignment');

      const throwing = await brainRuntime('deck_mode_throwing_brain');
      throwing.runtime.setSupervisionSnapshotResolver(() => { throw new Error('session store unavailable'); });
      const thrown = await throwing.nextTurnText();
      expect(thrown).toContain(ON_BODY);
      expect(thrown).not.toContain('task_assignment');

      const unknown = await brainRuntime('deck_mode_unknown_brain');
      unknown.runtime.setSupervisionSnapshotResolver(() => ({ mode: 'manual' as never }));
      const unknownText = await unknown.nextTurnText();
      expect(unknownText).toContain(OFF_BODY);
      expect(unknownText).not.toContain('task_assignment');
    });

    it('tracks automaticSupervision and auditMode separately across supervised / supervised_audit / off transitions and refreshes system text', async () => {
      const { runtime, nextTurnText, refreshSessionSystemText } = await brainRuntime('deck_mode_four_state_brain');
      let mode: 'supervised' | 'supervised_audit' | 'off' = 'supervised';
      runtime.setSupervisionSnapshotResolver(() => ({ mode }));

      // supervised: automaticSupervision=true, auditMode='off'
      const supFirst = await nextTurnText();
      expect(supFirst).toContain(FULL);
      expect(supFirst).toContain(ON_BODY);
      expect(supFirst).toContain('"auditMode":"off"');
      expect(supFirst).not.toContain(ON_DUTY);
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(0);

      // Same mode re-asserts by ref with both fields accurate and no refresh.
      const supRef = await nextTurnText();
      expect(supRef).toContain(REF);
      expect(supRef).toContain(ON_BODY);
      expect(supRef).toContain('"auditMode":"off"');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(0);

      // supervised -> off: automaticSupervision flips true -> false while auditMode stays 'off'.
      mode = 'off';
      const offText = await nextTurnText();
      expect(offText).toContain(FULL);
      expect(offText).toContain(OFF_BODY);
      expect(offText).toContain('"auditMode":"off"');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(1);

      // off -> supervised_audit: both flip on.
      mode = 'supervised_audit';
      const auditOnText = await nextTurnText();
      expect(auditOnText).toContain(FULL);
      expect(auditOnText).toContain(ON_BODY);
      expect(auditOnText).toContain('"auditMode":"on"');
      expect(auditOnText).toContain(ON_DUTY);
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(2);

      // supervised_audit -> supervised: auditMode flips on -> off while automaticSupervision stays true.
      mode = 'supervised';
      const backToSup = await nextTurnText();
      expect(backToSup).toContain(FULL);
      expect(backToSup).toContain(ON_BODY);
      expect(backToSup).toContain('"auditMode":"off"');
      expect(backToSup).not.toContain(ON_DUTY);
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(3);
    });
  });

  it('preserves semantic recent-summary sourceSessionName through emitted memory.context', async () => {
    const result: MemorySearchResult = {
      items: [{
        id: 'semantic-recent-summary',
        type: 'processed',
        projectId: 'github-im4codes/im4codes/imcodes',
        scope: 'personal',
        sourceSessionName: '  deck_current_brain  ',
        projectionClass: 'recent_summary',
        summary: 'Current-window summary selected through semantic recall',
        relevanceScore: 0.95,
        createdAt: 100,
      }],
      stats: {
        totalRecords: 1,
        matchedRecords: 1,
        recentSummaryCount: 1,
        durableCandidateCount: 0,
        projectCount: 1,
        stagedEventCount: 0,
        dirtyTargetCount: 0,
        pendingJobCount: 0,
      },
    };
    searchLocalMemorySemanticMock.mockResolvedValue(result);

    const provider = makeProvider();
    const runtime = new TransportSessionRuntime(provider, 'deck_current_brain');
    runtime.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'github-im4codes/im4codes/imcodes' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await runtime.initialize({ sessionKey: 'deck_current_brain' });
    timelineEmitterEmitMock.mockClear();

    runtime.send('Continue the current session work', 'current-user-event');
    await waitForProviderSend(provider);

    expect(provider.send).toHaveBeenCalledWith(
      'provider-session-1',
      expect.objectContaining({
        memoryRecall: expect.objectContaining({
          items: [expect.objectContaining({
            projectionClass: 'recent_summary',
            sourceSessionName: 'deck_current_brain',
          })],
        }),
      }),
    );
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_current_brain',
      'memory.context',
      expect.objectContaining({
        relatedToEventId: 'transport-user:current-user-event',
        items: [expect.objectContaining({
          projectionClass: 'recent_summary',
          sourceSessionName: 'deck_current_brain',
        })],
      }),
      expect.objectContaining({ source: 'daemon', confidence: 'high' }),
    );

    await runtime.kill();
  });
});

describe('TransportSessionRuntime cross-vendor handoff one-shot guard', () => {
  it('injects on the first ordinary turn and consumes only after provider acceptance', async () => {
    const provider = makeProvider();
    const send = provider.send as ReturnType<typeof vi.fn>;
    let complete: ((sessionId: string, message: AgentMessage) => void) | undefined;
    provider.onComplete = (callback) => { complete = callback; return () => undefined; };
    const runtime = new TransportSessionRuntime(provider, 'handoff-one-shot');
    await runtime.initialize({
      sessionKey: 'handoff-one-shot',
      pendingHandoff: {
        text: 'IM.codes cross-vendor handoff\nNon-authoritative prior context',
        sourceAgentType: 'claude-code-sdk', sourceRuntimeType: 'transport',
        sourceConversationKey: 'cc-native', cutoff: { epoch: 1, seq: 2, ts: 3 },
        createdAt: Date.now(), tokenCount: 8,
      },
    });
    runtime.send('first', 'first-id');
    await waitForProviderSend(provider);
    expect(send.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ messagePreamble: expect.stringContaining('Non-authoritative prior context') }));
    complete?.('provider-session-1', { id: 'done-1', sessionId: 'provider-session-1', kind: 'text', role: 'assistant', content: 'ok', timestamp: Date.now(), status: 'complete' });
    await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));
    send.mockClear();
    runtime.send('second', 'second-id');
    await waitForProviderSend(provider);
    expect(send.mock.calls[0]?.[1]?.messagePreamble ?? '').not.toContain('Non-authoritative prior context');
    await runtime.kill();
  });

  it('retains the handoff when the provider rejects the first send', async () => {
    const provider = makeProvider();
    const send = provider.send as ReturnType<typeof vi.fn>;
    send.mockRejectedValueOnce(new Error('provider busy')).mockResolvedValue(undefined);
    const runtime = new TransportSessionRuntime(provider, 'handoff-retry');
    await runtime.initialize({
      sessionKey: 'handoff-retry',
      pendingHandoff: {
        text: 'Non-authoritative prior context', sourceAgentType: 'claude-code-sdk', sourceRuntimeType: 'transport',
        cutoff: { epoch: 1, seq: 2, ts: 3 }, createdAt: Date.now(), tokenCount: 4,
      },
    });
    runtime.send('first', 'retry-first');
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    send.mockClear();
    runtime.send('retry', 'retry-second');
    await waitForProviderSend(provider);
    expect(send.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ messagePreamble: expect.stringContaining('Non-authoritative prior context') }));
    await runtime.kill();
  });
});

it('consumes handoff before a late STOP cancellation can trigger a duplicate retry', async () => {
  const provider = makeProvider();
  const send = provider.send as ReturnType<typeof vi.fn>;
  const runtime = new TransportSessionRuntime(provider, 'handoff-cancel-race');
  await runtime.initialize({
    sessionKey: 'handoff-cancel-race',
    pendingHandoff: {
      text: 'Non-authoritative prior context', sourceAgentType: 'claude-code-sdk', sourceRuntimeType: 'transport',
      cutoff: { epoch: 1, seq: 2, ts: 3 }, createdAt: Date.now(), tokenCount: 4,
    },
  });
  let stopIssued = false;
  send.mockImplementationOnce(async () => {
    if (!stopIssued) {
      stopIssued = true;
      await runtime.cancel();
    }
  });
  runtime.send('first', 'cancel-first');
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  send.mockClear();
  runtime.send('retry', 'cancel-retry');
  await waitForProviderSend(provider);
  expect(send.mock.calls[0]?.[1]?.messagePreamble ?? '').not.toContain('Non-authoritative prior context');
  await runtime.kill();
});

it('returns session.send acknowledgement while waiting, then dispatches the first turn with the resolved handoff', async () => {
  const provider = makeProvider();
  const send = provider.send as ReturnType<typeof vi.fn>;
  const runtime = new TransportSessionRuntime(provider, 'handoff-ack-order');
  await runtime.initialize({ sessionKey: 'handoff-ack-order' });
  let resolveHandoff!: (pack: { text: string; sourceAgentType: string; sourceRuntimeType: 'transport'; sourceConversationKey: string; cutoff: { epoch: number; seq: number; ts: number }; createdAt: number; tokenCount: number }) => void;
  const ready = new Promise<Parameters<typeof resolveHandoff>[0]>((resolve) => { resolveHandoff = resolve; });
  runtime.setPendingHandoffReady(ready, 200);
  const started = Date.now();
  const result = runtime.send('ordinary', 'ack-order');
  expect(result).toBe('sent');
  expect(Date.now() - started).toBeLessThan(250);
  resolveHandoff({
    text: 'prior context', sourceAgentType: 'claude-code', sourceRuntimeType: 'transport', sourceConversationKey: 'source',
    cutoff: { epoch: 1, seq: 2, ts: 3 }, createdAt: Date.now(), tokenCount: 2,
  });
  await waitForProviderSend(provider);
  expect(send.mock.calls[0]?.[1]?.messagePreamble).toContain('prior context');
  expect(Date.now() - started).toBeLessThan(500);
  await runtime.kill();
});

it('startup-restored pending handoff invokes the persistence callback exactly once on acceptance', async () => {
  const provider = makeProvider();
  const runtime = new TransportSessionRuntime(provider, 'handoff-restore');
  await runtime.initialize({
    sessionKey: 'handoff-restore',
    pendingHandoff: {
      text: 'restored pending context', sourceAgentType: 'claude-code-sdk', sourceRuntimeType: 'transport',
      cutoff: { epoch: 9, seq: 4, ts: 5 }, createdAt: Date.now(), tokenCount: 3,
    },
  });
  let consumed = 0;
  runtime.setPendingHandoffConsumedHandler(() => { consumed += 1; });
  runtime.send('first after restart', 'restore-first');
  await waitForProviderSend(provider);
  expect(consumed).toBe(1);
  await runtime.kill();
});

it('restart-accept-restart does not inject a restored pack twice', async () => {
  const pack = {
    text: 'restored once', sourceAgentType: 'claude-code-sdk', sourceRuntimeType: 'transport' as const,
    cutoff: { epoch: 4, seq: 8, ts: 9 }, createdAt: Date.now(), tokenCount: 2,
  };
  let persisted: typeof pack | undefined = pack;
  const firstProvider = makeProvider();
  const first = new TransportSessionRuntime(firstProvider, 'handoff-restart-once');
  await first.initialize({ sessionKey: 'handoff-restart-once', pendingHandoff: persisted });
  first.setPendingHandoffConsumedHandler(() => { persisted = undefined; });
  first.send('accept restored', 'restart-accept');
  await waitForProviderSend(firstProvider);
  expect(firstProvider.send.mock.calls[0]?.[1]?.messagePreamble).toContain('restored once');
  await first.kill();

  const secondProvider = makeProvider();
  const second = new TransportSessionRuntime(secondProvider, 'handoff-restart-once');
  await second.initialize({ sessionKey: 'handoff-restart-once', ...(persisted ? { pendingHandoff: persisted } : {}) });
  second.send('after second restart', 'restart-second');
  await waitForProviderSend(secondProvider);
  expect(secondProvider.send.mock.calls[0]?.[1]?.messagePreamble ?? '').not.toContain('restored once');
  await second.kill();
});

it('auto-continuation system turn consumes pending handoff once without duplicating onto subsequent user turn', async () => {
  const provider = makeProvider();
  let completeCb: ((sessionId: string, message: AgentMessage) => void) | undefined;
  provider.onComplete = (cb) => {
    completeCb = cb;
    return () => undefined;
  };
  const send = provider.send as ReturnType<typeof vi.fn>;
  const runtime = new TransportSessionRuntime(provider, 'handoff-auto-continue');
  await runtime.initialize({ sessionKey: 'handoff-auto-continue' });
  let resolveHandoff!: (pack: { text: string; sourceAgentType: string; sourceRuntimeType: 'transport'; sourceConversationKey: string; cutoff: { epoch: number; seq: number; ts: number }; createdAt: number; tokenCount: number }) => void;
  const ready = new Promise<Parameters<typeof resolveHandoff>[0]>((resolve) => { resolveHandoff = resolve; });
  let consumed = 0;
  runtime.setPendingHandoffConsumedHandler(() => { consumed += 1; });
  runtime.setPendingHandoffReady(ready, 200);

  const continueResult = runtime.send(
    'Continue the interrupted work from the handoff context above.',
    'handoff-continue-1',
    undefined,
    undefined,
    { queuePlacement: 'front', timelineCommitted: true, messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM },
  );
  expect(continueResult).toBe('sent');
  resolveHandoff({
    text: 'interrupted task summary', sourceAgentType: 'codex-sdk', sourceRuntimeType: 'transport', sourceConversationKey: 'source-k',
    cutoff: { epoch: 2, seq: 10, ts: 100 }, createdAt: Date.now(), tokenCount: 4,
  });
  await waitForProviderSend(provider);
  expect(send.mock.calls[0]?.[1]?.messagePreamble).toContain('interrupted task summary');
  expect(consumed).toBe(1);

  completeCb?.('provider-session-1', { id: 'm1', role: 'assistant', content: 'resumed', timestamp: Date.now() } as AgentMessage);
  await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));
  runtime.send('follow-up human turn', 'human-turn-2');
  await vi.waitFor(() => expect(send.mock.calls.length).toBe(2));
  expect(send.mock.calls[1]?.[1]?.messagePreamble ?? '').not.toContain('interrupted task summary');
  expect(consumed).toBe(1);
  await runtime.kill();
});

describe('Pair pause during asynchronous pre-provider assembly', () => {
  beforeEach(() => {
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    timelineEmitterEmitMock.mockReset();
    searchLocalMemorySemanticMock.mockReset();
    collectRecentSummarySyncCandidatesMock.mockReset();
    collectRecentSummarySyncCandidatesMock.mockResolvedValue([]);
  });

  afterEach(() => {
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    timelineEmitterEmitMock.mockReset();
    searchLocalMemorySemanticMock.mockReset();
    collectRecentSummarySyncCandidatesMock.mockReset();
  });

  it.each([false, true])('drops a stale wake but preserves ordinary text and ids (mixed=%s)', async (mixed) => {
    const { getTaskPairStore, TaskPairStore, setTaskPairStoreForTests } = await import('../../src/daemon/task-pairs/store.js');
    const { pausePair } = await import('../../src/daemon/task-pairs/suspension.js');
    const { sendTaskPairMessage, setTaskPairDeliveryDepsForTests } = await import('../../src/daemon/task-pairs/delivery.js');
    const { resolveTransportQueueEntryAdmission } = await import('../../src/daemon/delegation-reply-task-liveness.js');
    resetTransportQueueStoreForTests(); resetContextStoreClientForTests();
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    const session = 'deck_e2e_pause_transport';
    const brain = 'deck_e2e_pause_transport_brain';
    const store = getTaskPairStore();
    putTaskPairFixture(store, 'pause-runtime', { taskId: 'pause-runtime-task', brain, executor: session, auditor: 'none', status: 'working', flags: [], flagSides: {}, round: 0, blocking: ['P0'], previousAuditors: [], capCounts: {}, capRound: 0, createdAt: 1, updatedAt: 1 });
    let messageId = '';
    setTaskPairDeliveryDepsForTests({ send: async (_target, _text, id) => { messageId = id; } });
    await sendTaskPairMessage(session, 'pause-runtime-task', 'nudge-executor', 'obsolete pair wake');
    const provider = makeProvider();
    let complete: ((id: string, message: AgentMessage) => void) | undefined;
    provider.onComplete = (callback) => { complete = callback; return () => {}; };
    const runtime = new TransportSessionRuntime(provider, session);
    runtime.pendingDrainAdmission = (entry) => resolveTransportQueueEntryAdmission(session, entry);
    let release!: () => void;
    let called!: () => void;
    const entered = new Promise<void>((resolve) => { called = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    try {
      await runtime.initialize({ sessionKey: session });
      if (mixed) { runtime.send('owner turn', 'pause-owner'); await waitForProviderSend(provider); }
      runtime.setContextBootstrapResolver(async () => { called(); await blocked; return { diagnostics: [], localProcessedFreshness: 'fresh' }; });
      runtime.send('obsolete pair wake', messageId);
      runtime.send('ordinary text must survive', 'pause-ordinary-id');
      if (mixed) complete?.('provider-session-1', { id: 'owner-done', sessionId: 'provider-session-1', kind: 'text', role: 'assistant', content: 'done', timestamp: Date.now(), status: 'complete' });
      await entered;
      pausePair('pause-runtime', 'pause-runtime-task', brain, 'manual');
      release();
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(mixed ? 2 : 1), { timeout: 5_000 });
      const calls = (provider.send as ReturnType<typeof vi.fn>).mock.calls;
      const payload = calls[calls.length - 1]![1];
      expect(typeof payload === 'string' ? payload : payload.userMessage).toBe('ordinary text must survive');
      expect(runtime.activeDispatchEntriesForResend.map((entry) => entry.clientMessageId)).toEqual(['pause-ordinary-id']);
    } finally {
      release(); await runtime.kill(); setTaskPairDeliveryDepsForTests(undefined); setTaskPairStoreForTests(undefined);
      resetTransportQueueStoreForTests(); resetContextStoreClientForTests();
    }
  });

  it('delivers queued brain-line-pass-done across passed -> done race during async context assembly, while still dropping cancelled/dismissed', async () => {
    const { getTaskPairStore, TaskPairStore, setTaskPairStoreForTests } = await import('../../src/daemon/task-pairs/store.js');
    const { sendTaskPairMessage, setTaskPairDeliveryDepsForTests } = await import('../../src/daemon/task-pairs/delivery.js');
    const { resolveTransportQueueEntryAdmission } = await import('../../src/daemon/delegation-reply-task-liveness.js');
    resetTransportQueueStoreForTests(); resetContextStoreClientForTests();
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    const brain = 'deck_e2e_pass_done_brain';
    const exec = 'deck_e2e_pass_done_exec';
    const store = getTaskPairStore();
    putTaskPairFixture(store, 'pass-done-runtime', {
      taskId: 'pass-done-race',
      brain,
      executor: exec,
      auditor: 'deck_e2e_pass_done_aud',
      status: 'passed',
      flags: [],
      flagSides: {},
      round: 2,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 2,
      createdAt: 1,
      updatedAt: 1,
    });
    const sentIds: string[] = [];
    setTaskPairDeliveryDepsForTests({ send: async (_target, _text, id) => { sentIds.push(id); } });
    await sendTaskPairMessage(brain, 'pass-done-race', 'brain-line-pass-done', 'PASS notice for pass-done-race');
    await sendTaskPairMessage(brain, 'pass-done-race', 'brain-line-pass-done', 'Dismissed notice should drop');

    const provider = makeProvider();
    const runtime = new TransportSessionRuntime(provider, brain);
    runtime.pendingDrainAdmission = (entry) => resolveTransportQueueEntryAdmission(brain, entry);
    let release!: () => void;
    let called!: () => void;
    const entered = new Promise<void>((resolve) => { called = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    try {
      await runtime.initialize({ sessionKey: brain });
      runtime.setContextBootstrapResolver(async () => { called(); await blocked; return { diagnostics: [], localProcessedFreshness: 'fresh' }; });
      runtime.send('PASS notice for pass-done-race', sentIds[0]!);
      await entered;
      // Executor emits DONE before context assembly completes.
      putTaskPairFixture(store, 'pass-done-runtime', {
        ...store.getPair('pass-done-runtime', 'pass-done-race')!.state,
        status: 'done',
        updatedAt: 2,
      });
      release();
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      const payload = (provider.send as ReturnType<typeof vi.fn>).mock.calls[0]![1];
      expect(typeof payload === 'string' ? payload : payload.userMessage).toBe('PASS notice for pass-done-race');

      // Once integration is dismissed, a queued brain-line-pass-done MUST be dropped.
      putTaskPairFixture(store, 'pass-done-runtime', {
        ...store.getPair('pass-done-runtime', 'pass-done-race')!.state,
        integrationDismissedAt: 3,
        updatedAt: 3,
      });
      expect(resolveTransportQueueEntryAdmission(brain, { clientMessageId: sentIds[1]!, text: 'Dismissed notice' })).toBe('stale');
    } finally {
      release(); await runtime.kill(); setTaskPairDeliveryDepsForTests(undefined); setTaskPairStoreForTests(undefined);
      resetTransportQueueStoreForTests(); resetContextStoreClientForTests();
    }
  });

  it('preserves full sessionSystemText across /compact, commandMode, and handoff without prematurely registering Brain contract on /compact', async () => {
    let complete: ((sessionId: string, message: AgentMessage) => void) | undefined;
    const provider = makeProvider();
    provider.onComplete = (callback) => {
      complete = callback;
      return () => undefined;
    };
    const runtime = new TransportSessionRuntime(provider, 'deck_proj_brain');
    try {
      await runtime.initialize({
        sessionKey: 'deck_proj_brain',
        sessionName: 'deck_proj_brain',
        role: 'brain',
        description: 'Project Brain description',
        systemPrompt: 'Custom Brain system prompt',
        identityPrompt: '<imcodes-agent-identity>\nPRESERVED_IDENTITY\n</imcodes-agent-identity>',
        pendingHandoff: {
          text: 'Handoff summary context',
          sourceAgentType: 'claude-code-sdk',
          sourceRuntimeType: 'transport',
          sourceConversationKey: 'cc-prev',
          cutoff: { epoch: 1, seq: 1, ts: 10 },
          createdAt: Date.now(),
          tokenCount: 5,
        },
      });

      // 1. /compact on turn 1 keeps full sessionSystemText while keeping user text byte-clean and holding handoff
      runtime.send('/compact', 'c-1');
      await waitForProviderSend(provider);
      const sendMock = provider.send as ReturnType<typeof vi.fn>;
      const p1 = sendMock.mock.calls[0]![1];
      expect(p1.userMessage).toBe('/compact');
      expect(p1.assembledMessage).toBe('/compact');
      expect(p1.messagePreamble).toBeUndefined();
      expect(p1.sessionSystemText).toContain('PRESERVED_IDENTITY');
      expect(p1.sessionSystemText).toContain('Project Brain description');
      expect(p1.sessionSystemText).toContain('Custom Brain system prompt');
      expect(p1.context?.brainContractRegistered).not.toBe(true);
      complete?.('provider-session-1', {
        id: 'done-c-1', sessionId: 'provider-session-1', kind: 'text', role: 'assistant',
        content: 'ok', timestamp: Date.now(), status: 'complete',
      });

      // 2. commandMode on turn 2 keeps full sessionSystemText, keeps command raw, and holds handoff
      runtime.send('raw shell cmd', 'cmd-2', undefined, undefined, { commandMode: true });
      await vi.waitFor(() => expect(sendMock).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      const p2 = sendMock.mock.calls[1]![1];
      expect(p2.userMessage).toBe('raw shell cmd');
      expect(p2.assembledMessage).toBe('raw shell cmd');
      expect(p2.messagePreamble).toBeUndefined();
      expect(p2.sessionSystemText).toContain('PRESERVED_IDENTITY');
      expect(p2.sessionSystemText).toContain('Project Brain description');
      expect(p2.sessionSystemText).toContain('Custom Brain system prompt');
      complete?.('provider-session-1', {
        id: 'done-cmd-2', sessionId: 'provider-session-1', kind: 'text', role: 'assistant',
        content: 'ok', timestamp: Date.now(), status: 'complete',
      });

      // 3. Ordinary turn 3 receives both the held handoff preamble and full sessionSystemText
      runtime.send('continue project work', 'ord-3');
      await vi.waitFor(() => expect(sendMock).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      const p3 = sendMock.mock.calls[2]![1];
      expect(p3.messagePreamble).toContain('Handoff summary context');
      expect(p3.sessionSystemText).toContain('PRESERVED_IDENTITY');
      expect(p3.sessionSystemText).toContain('Project Brain description');
    } finally {
      await runtime.kill();
    }
  });

  it('reconciles idle and drains queued messages when recoverSilentActiveTurn cancel settles asynchronously and emits late CANCELLED', async () => {
    let completeCb: ((sessionId: string, message: AgentMessage) => void) | undefined;
    let errorCb: ((sessionId: string, error: ProviderError) => void) | undefined;
    let providerBusy = false;
    let resolveCancel: (() => void) | undefined;
    const provider = makeProvider();
    provider.onComplete = (cb) => {
      completeCb = cb;
      return () => undefined;
    };
    provider.onError = (cb) => {
      errorCb = cb;
      return () => undefined;
    };
    provider.getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current' as const,
      activeWorkCount: providerBusy ? 1 : 0,
      activeToolCount: 0,
      busyReasons: providerBusy ? ['provider_wait' as const] : [],
      updatedAt: Date.now(),
    }));
    provider.send = vi.fn(async () => {
      providerBusy = true;
    });
    provider.cancel = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveCancel = resolve;
      });
    });

    const runtime = new TransportSessionRuntime(provider, 'deck_cd_brain');
    const statuses: string[] = [];
    runtime.onStatusChange = (status) => statuses.push(status);
    try {
      await runtime.initialize({ sessionKey: 'deck_cd_brain', sessionName: 'deck_cd_brain', role: 'brain' });

      // Case 1: Empty queue — recoverSilentActiveTurn hits provider_wait synchronously,
      // then late CANCELLED arrives after cancel() and clears provider_wait -> transitions to idle.
      runtime.send('turn 1', 'm1');
      await waitForProviderSend(provider);
      expect(runtime.recoverSilentActiveTurn({ nowMs: Date.now() + 900_000, staleMs: 720_000, reason: 'health-poll-stale-active-turn' })).toBe(true);
      expect(provider.cancel).toHaveBeenCalledWith('provider-session-1', {
        origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
        reason: 'health-poll-stale-active-turn',
      });
      expect(runtime.getStatus()).toBe('tool_running');

      resolveCancel?.();
      await new Promise((r) => setTimeout(r, 20));
      providerBusy = false;
      errorCb?.('provider-session-1', {
        code: PROVIDER_ERROR_CODES.CANCELLED,
        message: 'ACP session owner changed or stopped',
        recoverable: true,
      });

      await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'), { timeout: 5_000 });
      expect(statuses).not.toContain('error');
      expect(timelineEmitterEmitMock.mock.calls.some(([, evt, payload]) => evt === 'session.state' && payload?.state === 'error')).toBe(false);

      // Case 2: Queued follow-up message — recoverSilentActiveTurn defers drain while provider_wait is live,
      // then once cancel() resolves & clears provider_wait (without any error event), .finally() drains queue!
      provider.cancel = vi.fn(async () => {
        await new Promise<void>((resolve) => {
          resolveCancel = resolve;
        });
        providerBusy = false;
      });
      runtime.send('turn 2', 'm2');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      runtime.send('queued follow-up', 'm3');
      expect(runtime.recoverSilentActiveTurn({ nowMs: Date.now() + 900_000, staleMs: 720_000, reason: 'health-poll-stale-active-turn' })).toBe(true);
      expect(provider.send).toHaveBeenCalledTimes(2);
      expect(provider.cancel).toHaveBeenCalledTimes(1);

      resolveCancel?.();
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      expect((provider.send as ReturnType<typeof vi.fn>).mock.calls[2]?.[1]?.memoryRecall).toBeUndefined();
      providerBusy = false;
      completeCb?.('provider-session-1', {
        id: 'done-3',
        sessionId: 'provider-session-1',
        kind: 'text',
        role: 'assistant',
        content: 'queued ok',
        timestamp: Date.now(),
        status: 'complete',
      });
      await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'), { timeout: 5_000 });
      expect(statuses).not.toContain('error');
    } finally {
      resolveCancel?.();
      await runtime.kill();
    }
  });

  it('does not issue duplicate provider.cancel when recoverSilentActiveTurn settles while provider.send is still in flight', async () => {
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    let completeCb: ((sessionId: string, message: AgentMessage) => void) | undefined;
    let providerBusy = false;
    let resolveFirstSend!: () => void;
    let resolveCancel!: () => void;
    let sendCount = 0;

    const provider = makeProvider();
    provider.onComplete = (cb) => {
      completeCb = cb;
      return () => undefined;
    };
    provider.getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current' as const,
      activeWorkCount: providerBusy ? 1 : 0,
      activeToolCount: 0,
      busyReasons: providerBusy ? ['provider_wait' as const] : [],
      updatedAt: Date.now(),
    }));
    provider.send = vi.fn(async () => {
      sendCount += 1;
      providerBusy = true;
      if (sendCount === 1) {
        await new Promise<void>((resolve) => {
          resolveFirstSend = resolve;
        });
      }
    });
    provider.cancel = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveCancel = resolve;
      });
      providerBusy = false;
    });

    const runtime = new TransportSessionRuntime(provider, 'deck_race_dup_cancel');
    const statuses: string[] = [];
    runtime.onStatusChange = (status) => statuses.push(status);
    try {
      await runtime.initialize({ sessionKey: 'deck_race_dup_cancel', sessionName: 'deck_race_dup_cancel', role: 'brain' });

      runtime.send('turn 1', 'dup-m1');
      await waitForProviderSend(provider);
      runtime.send('follow-up', 'dup-m2');

      expect(runtime.recoverSilentActiveTurn({ nowMs: Date.now() + 900_000, staleMs: 720_000, reason: 'health-poll-stale-active-turn' })).toBe(true);
      expect(provider.cancel).toHaveBeenCalledTimes(1);

      // Resolving provider.send after external settlement must NOT trigger a second provider.cancel.
      resolveFirstSend();
      await new Promise((r) => setTimeout(r, 20));
      expect(provider.cancel).toHaveBeenCalledTimes(1);
      expect(provider.send).toHaveBeenCalledTimes(1);

      // Resolving the single in-flight cancel reconciles and drains the queued message.
      resolveCancel();
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      providerBusy = false;
      completeCb?.('provider-session-1', {
        id: 'done-2',
        sessionId: 'provider-session-1',
        kind: 'text',
        role: 'assistant',
        content: 'queued ok',
        timestamp: Date.now(),
        status: 'complete',
      });
      await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'), { timeout: 5_000 });
      expect(statuses).not.toContain('error');
    } finally {
      resolveFirstSend?.();
      resolveCancel?.();
      await runtime.kill();
      resetTransportQueueStoreForTests();
      resetContextStoreClientForTests();
    }
  });

  it('reconciles idle and drains queued messages when _sendNow performs the sole late provider.cancel after external settlement', async () => {
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    let completeCb: ((sessionId: string, message: AgentMessage) => void) | undefined;
    let providerBusy = false;
    let resolveFirstSend!: () => void;
    let resolveLateCancel!: () => void;
    let sendCount = 0;

    const provider = makeProvider();
    provider.onComplete = (cb) => {
      completeCb = cb;
      return () => undefined;
    };
    provider.getActiveWorkSnapshot = vi.fn(() => ({
      status: 'current' as const,
      activeWorkCount: providerBusy ? 1 : 0,
      activeToolCount: 0,
      busyReasons: providerBusy ? ['provider_wait' as const] : [],
      updatedAt: Date.now(),
    }));
    provider.send = vi.fn(async () => {
      sendCount += 1;
      providerBusy = true;
      if (sendCount === 1) {
        await new Promise<void>((resolve) => {
          resolveFirstSend = resolve;
        });
      }
    });
    // First cancel attempt (from recoverSilentActiveTurn) throws synchronously before launching
    // async cancel, leaving _sendNow late-cancel fallback as the sole successful provider.cancel.
    provider.cancel = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error('transient cancel dispatch failure');
      })
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          resolveLateCancel = resolve;
        });
        providerBusy = false;
      });

    const runtime = new TransportSessionRuntime(provider, 'deck_race_sole_late_cancel');
    const statuses: string[] = [];
    runtime.onStatusChange = (status) => statuses.push(status);
    try {
      await runtime.initialize({ sessionKey: 'deck_race_sole_late_cancel', sessionName: 'deck_race_sole_late_cancel', role: 'brain' });

      runtime.send('turn 1', 'sole-m1');
      await waitForProviderSend(provider);
      runtime.send('follow-up', 'sole-m2');

      expect(runtime.recoverSilentActiveTurn({ nowMs: Date.now() + 900_000, staleMs: 720_000, reason: 'health-poll-stale-active-turn' })).toBe(true);
      expect(provider.cancel).toHaveBeenCalledTimes(1);

      resolveFirstSend();
      await vi.waitFor(() => expect(provider.cancel).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      resolveLateCancel();

      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      providerBusy = false;
      completeCb?.('provider-session-1', {
        id: 'done-2',
        sessionId: 'provider-session-1',
        kind: 'text',
        role: 'assistant',
        content: 'queued ok',
        timestamp: Date.now(),
        status: 'complete',
      });
      await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'), { timeout: 5_000 });
      expect(statuses).not.toContain('error');
    } finally {
      resolveFirstSend?.();
      resolveLateCancel?.();
      await runtime.kill();
      resetTransportQueueStoreForTests();
      resetContextStoreClientForTests();
    }
  });

  it('does not clobber a newer active turn when an earlier stale-turn cancel settles or emits late error', async () => {
    let errorCb: ((sessionId: string, error: ProviderError) => void) | undefined;
    let resolveStaleCancel: (() => void) | undefined;
    const provider = makeProvider();
    provider.onError = (cb) => {
      errorCb = cb;
      return () => undefined;
    };
    provider.send = vi.fn().mockResolvedValue(undefined);
    provider.cancel = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveStaleCancel = resolve;
      });
    });

    const runtime = new TransportSessionRuntime(provider, 'deck_cd_brain');
    try {
      await runtime.initialize({ sessionKey: 'deck_cd_brain', sessionName: 'deck_cd_brain', role: 'brain' });

      runtime.send('stale turn', 't1');
      await waitForProviderSend(provider);
      expect(runtime.recoverSilentActiveTurn({ nowMs: Date.now() + 900_000, staleMs: 720_000 })).toBe(true);

      // A new turn starts before the old cancel settles
      runtime.send('new turn', 't2');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(runtime.getStatus()).toBe('thinking');

      resolveStaleCancel?.();
      errorCb?.('provider-session-1', {
        code: PROVIDER_ERROR_CODES.CANCELLED,
        message: 'ACP session owner changed or stopped',
        recoverable: true,
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(runtime.getStatus()).toBe('thinking');
    } finally {
      resolveStaleCancel?.();
      await runtime.kill();
    }
  });

  it('recoverSilentActiveTurn uses PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG even when called without an explicit reason', async () => {
    const provider = makeProvider();
    provider.send = vi.fn().mockResolvedValue(undefined);
    const cancelSpy = vi.fn(async () => undefined);
    provider.cancel = cancelSpy;

    const runtime = new TransportSessionRuntime(provider, 'deck_default_stale_watchdog');
    try {
      await runtime.initialize({ sessionKey: 'deck_default_stale_watchdog', sessionName: 'deck_default_stale_watchdog' });
      runtime.send('hung turn', 't-default-stale');
      await waitForProviderSend(provider);

      expect(runtime.recoverSilentActiveTurn({ nowMs: Date.now() + 900_000 })).toBe(true);
      await vi.waitFor(() => expect(cancelSpy).toHaveBeenCalledTimes(1), { timeout: 2_000 });
      expect(cancelSpy).toHaveBeenCalledWith('provider-session-1', expect.objectContaining({
        origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      }));
    } finally {
      await runtime.kill();
    }
  });

  it('preserves system prompt, preferences, and semantic memory recall for Unix-path prompts while still skipping them for slash controls', async () => {
    searchLocalMemorySemanticMock.mockResolvedValue({
      items: [{
        id: 'unix-path-hit',
        type: 'processed',
        projectId: 'github-im4codes/im4codes/imcodes',
        scope: 'personal',
        projectionClass: 'recent_summary',
        summary: 'Use scp when downloading server credentials cleanly',
        relevanceScore: 0.92,
        createdAt: 100,
      }],
      stats: {
        totalRecords: 1,
        matchedRecords: 1,
        recentSummaryCount: 1,
        durableCandidateCount: 0,
        projectCount: 1,
        stagedEventCount: 0,
        dirtyTargetCount: 0,
        pendingJobCount: 0,
      },
    } satisfies MemorySearchResult);

    let onCompleteCb: ((sid: string, msg: AgentMessage) => void) | undefined;
    const provider = makeProvider();
    provider.onComplete = (cb) => {
      onCompleteCb = cb;
      return () => undefined;
    };
    const runtime = new TransportSessionRuntime(provider, 'deck_unix_path_recall');
    runtime.setContextBootstrapResolver(async () => ({
      namespace: { scope: 'personal', projectId: 'github-im4codes/im4codes/imcodes' },
      diagnostics: ['namespace:explicit'],
      localProcessedFreshness: 'fresh',
    }));
    await runtime.initialize({
      sessionKey: 'deck_unix_path_recall',
      sessionName: 'deck_unix_path_recall',
      systemPrompt: 'Custom Brain system prompt',
    });

    try {
      searchLocalMemorySemanticMock.mockClear();
      const unixPathMsg = '/www/ztx-new/secrets/admin-credentials.json 下载到本机';
      runtime.send(unixPathMsg, 'unix-path-recall-1');
      await waitForProviderSend(provider);
      expect(searchLocalMemorySemanticMock).toHaveBeenCalledTimes(1);
      expect(provider.send).toHaveBeenNthCalledWith(
        1,
        'provider-session-1',
        expect.objectContaining({
          userMessage: unixPathMsg,
          sessionSystemText: expect.stringContaining('Custom Brain system prompt'),
          memoryRecall: expect.objectContaining({
            items: [expect.objectContaining({ id: 'unix-path-hit' })],
          }),
        }),
      );
      onCompleteCb?.('provider-session-1', {
        id: 'resp-1',
        sessionId: 'provider-session-1',
        kind: 'text',
        role: 'assistant',
        content: 'done',
        timestamp: Date.now(),
        status: 'complete',
      });

      searchLocalMemorySemanticMock.mockClear();
      runtime.send('/help', 'ctrl-help-1');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(searchLocalMemorySemanticMock).not.toHaveBeenCalled();
      const secondPayload = (provider.send as ReturnType<typeof vi.fn>).mock.calls[1]?.[1];
      expect(secondPayload).toMatchObject({
        userMessage: '/help',
        assembledMessage: '/help',
      });
      expect(secondPayload?.memoryRecall).toBeUndefined();
    } finally {
      await runtime.kill();
    }
  });
});

describe('TransportSessionRuntime missed ask_question guard', () => {
  beforeEach(() => {
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    timelineEmitterEmitMock.mockReset();
    searchLocalMemorySemanticMock.mockReset();
    collectRecentSummarySyncCandidatesMock.mockReset();
    collectRecentSummarySyncCandidatesMock.mockResolvedValue([]);
  });

  afterEach(() => {
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllSummarySyncHistories();
    timelineEmitterEmitMock.mockReset();
    searchLocalMemorySemanticMock.mockReset();
    collectRecentSummarySyncCandidatesMock.mockReset();
  });

  it('detects missed ask_question turns with high precision while ignoring code blocks and normal replies', () => {
    expect(detectMissedAskQuestionTurn('我现在调用 ask_question。')).toBe(true);
    expect(detectMissedAskQuestionTurn('我会调用 ask_user。')).toBe(true);
    expect(detectMissedAskQuestionTurn('我会调用 ask_question。')).toBe(true);
    expect(detectMissedAskQuestionTurn('我将会用 AskUserQuestion 让你选。')).toBe(true);
    expect(detectMissedAskQuestionTurn('我现在用 ask_question 发给你确认：')).toBe(true);
    expect(detectMissedAskQuestionTurn('下面我通过 AskUserQuestion 发起提问。')).toBe(true);
    expect(detectMissedAskQuestionTurn('I will call ask_question now.')).toBe(true);
    expect(detectMissedAskQuestionTurn('Let me invoke AskUserQuestion with the options now.')).toBe(true);
    expect(detectMissedAskQuestionTurn('请选择你希望采用的方案：\n1. 自动重连 (Recommended)\n2. 手动触发')).toBe(true);
    expect(detectMissedAskQuestionTurn('Choose an option:\nA. Fast path\nB. Safe path\nReply with your choice.')).toBe(true);

    // Code spans / fenced code blocks mentioning ask_question must NOT trigger
    expect(detectMissedAskQuestionTurn('You can call `ask_question` or use `AskUserQuestion` in interactive sessions.')).toBe(false);
    expect(detectMissedAskQuestionTurn('Example:\n```ts\n// invoke ask_question here\nawait call("ask_question");\n```\nDone.')).toBe(false);
    // Third-person / explanatory prose, negation, task markers, progress summaries, and ordinary yes/no must NOT trigger
    expect(detectMissedAskQuestionTurn('The assistant can use ask_question to collect a decision.')).toBe(false);
    expect(detectMissedAskQuestionTurn('我不会调用 ask_question。')).toBe(false);
    expect(detectMissedAskQuestionTurn('系统接下来会调用 ask_question。')).toBe(false);
    expect(detectMissedAskQuestionTurn('我昨天用 ask_question 测试过。')).toBe(false);
    expect(detectMissedAskQuestionTurn('我想先总结已经完成的工作：\n1. 修改了 A\n2. 补齐了测试')).toBe(false);
    expect(detectMissedAskQuestionTurn('<!-- IMCODES_TASK READY_FOR_AUDIT tsk_123 -->\n请选择：\n1. A\n2. B')).toBe(false);
    expect(detectMissedAskQuestionTurn('请确认以下改动：\n1. 修改了 A\n2. 修改了 B\n全部测试已通过。')).toBe(false);
    expect(detectMissedAskQuestionTurn('1. Ran vitest\n2. Ran tsc\nAll checks passed.')).toBe(false);
    expect(detectMissedAskQuestionTurn('Done — should I go ahead and push?')).toBe(false);
  });

  function setupAskGuardRuntime(
    sessionName: string,
    opts?: { providerId?: string; withAnswerPendingQuestion?: boolean },
  ) {
    let onCompleteCb: ((sid: string, msg: AgentMessage) => void) | undefined;
    let onToolCallCb: ((sid: string, tool: ToolCallEvent) => void) | undefined;
    const provider = makeProvider();
    if (opts?.providerId) provider.id = opts.providerId;
    if (opts?.withAnswerPendingQuestion ?? true) {
      (provider as TransportProvider & { answerPendingQuestion?: unknown }).answerPendingQuestion = vi.fn(async () => true);
    }
    provider.onComplete = (cb) => {
      onCompleteCb = cb;
      return () => undefined;
    };
    provider.onToolCall = (cb) => {
      onToolCallCb = cb;
      return () => undefined;
    };
    const runtime = new TransportSessionRuntime(provider, sessionName);
    return {
      provider,
      runtime,
      emitComplete: (content: string) => onCompleteCb?.('provider-session-1', {
        id: `msg-${Math.random().toString(36).slice(2)}`,
        sessionId: 'provider-session-1',
        kind: 'text',
        role: 'assistant',
        content,
        timestamp: Date.now(),
        status: 'complete',
      }),
      emitToolCall: (tool: Partial<ToolCallEvent> & Pick<ToolCallEvent, 'id' | 'name' | 'status'>) => onToolCallCb?.('provider-session-1', {
        ...tool,
      }),
    };
  }

  it('nudges once on unfulfilled ask_question narration, skips timeline/history user bubble, caps retries at 1, and resets on next real user send', async () => {
    const { provider, runtime, emitComplete } = setupAskGuardRuntime('deck_main_ask_guard_narration');
    await runtime.initialize({ sessionName: 'deck_main_ask_guard_narration', sessionKey: 'deck_main_ask_guard_narration' });
    try {
      runtime.send('Which plan should we use?', 'user-msg-1');
      await waitForProviderSend(provider);
      expect(provider.send).toHaveBeenCalledTimes(1);
      const historyBeforeNudge = runtime.getHistory().filter((m) => m.role === 'user').length;
      timelineEmitterEmitMock.mockClear();

      // Turn 1 ends promising ask_question without invoking the tool -> triggers 1 runtime nudge.
      emitComplete('我现在用 ask_question 发给你确认：');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      const nudgePayload = (provider.send as ReturnType<typeof vi.fn>).mock.calls[1]?.[1];
      expect(nudgePayload?.userMessage).toContain('[IM.codes Runtime]');
      expect(nudgePayload?.userMessage).toContain('ask_question');

      // timelineCommitted + historyCommitted suppress fake user chat bubble and user history entry.
      const emittedUserMsgs = timelineEmitterEmitMock.mock.calls.filter((call) => call[1] === 'user.message');
      expect(emittedUserMsgs).toHaveLength(0);
      expect(runtime.getHistory().filter((m) => m.role === 'user')).toHaveLength(historyBeforeNudge);

      // Even if the nudged turn STILL forgets ask_question, retry budget is capped at 1 (no loop).
      emitComplete('请选择：\n1. 方案 A (Recommended)\n2. 方案 B');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(provider.send).toHaveBeenCalledTimes(2);
      expect(runtime.getStatus()).toBe('idle');

      // Next real user send resets the single-shot budget so future turns remain protected.
      runtime.send('Go ahead and confirm', 'user-msg-2');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      emitComplete('请选择要执行的步骤：\n1. 重启服务 (Recommended)\n2. 仅检查日志');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
    } finally {
      await runtime.kill();
    }
  });

  it('nudges on 2+ options with choice prompt on AGY_SDK_PROVIDER_ID even without answerPendingQuestion', async () => {
    const { provider, runtime, emitComplete } = setupAskGuardRuntime('deck_main_agy_guard', {
      providerId: AGY_SDK_PROVIDER_ID,
      withAnswerPendingQuestion: false,
    });
    await runtime.initialize({ sessionName: 'deck_main_agy_guard', sessionKey: 'deck_main_agy_guard' });
    try {
      runtime.send('Pick strategy', 'user-msg-1');
      await waitForProviderSend(provider);
      emitComplete('请选择：\n1. 方案一 (Recommended)\n2. 方案二');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    } finally {
      await runtime.kill();
    }
  });

  it('nudges MCP-backed providers (qwen) via ask_user without nudging non-MCP providers (grok-sdk)', async () => {
    const qwenSetup = setupAskGuardRuntime('deck_main_qwen_guard', {
      providerId: 'qwen',
      withAnswerPendingQuestion: false,
    });
    await qwenSetup.runtime.initialize({ sessionName: 'deck_main_qwen_guard', sessionKey: 'deck_main_qwen_guard' });
    try {
      qwenSetup.runtime.send('Pick strategy', 'user-msg-qwen');
      await waitForProviderSend(qwenSetup.provider);
      qwenSetup.emitComplete('请选择：\n1. 方案一 (Recommended)\n2. 方案二');
      await vi.waitFor(() => expect(qwenSetup.provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    } finally {
      await qwenSetup.runtime.kill();
    }

    const { provider, runtime, emitComplete } = setupAskGuardRuntime('deck_main_grok_guard', {
      providerId: 'grok-sdk',
      withAnswerPendingQuestion: false,
    });
    await runtime.initialize({ sessionName: 'deck_main_grok_guard', sessionKey: 'deck_main_grok_guard' });
    try {
      runtime.send('Pick strategy', 'user-msg-1');
      await waitForProviderSend(provider);
      emitComplete('请选择：\n1. 方案一 (Recommended)\n2. 方案二');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(provider.send).toHaveBeenCalledTimes(1);
      expect(runtime.getStatus()).toBe('idle');
    } finally {
      await runtime.kill();
    }
  });

  it('does NOT nudge on backtick/code explanations, when ask_question was observed, on sub-sessions, or when pending queue is non-empty', async () => {
    // 1. Technical explanation with backticked `ask_question`
    const codeExplain = setupAskGuardRuntime('deck_main_code_explain');
    await codeExplain.runtime.initialize({ sessionName: 'deck_main_code_explain', sessionKey: 'deck_main_code_explain' });
    try {
      codeExplain.runtime.send('Explain ask_question', 'u1');
      await waitForProviderSend(codeExplain.provider);
      codeExplain.emitComplete('In this codebase you can invoke `ask_question` via MCP.');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(codeExplain.provider.send).toHaveBeenCalledTimes(1);
    } finally {
      await codeExplain.runtime.kill();
    }

    // 2. Turn where isAskQuestionToolName was observed (running -> complete, and direct complete without running)
    const sawTool = setupAskGuardRuntime('deck_main_saw_ask');
    await sawTool.runtime.initialize({ sessionName: 'deck_main_saw_ask', sessionKey: 'deck_main_saw_ask' });
    try {
      sawTool.runtime.send('Ask me options', 'u1');
      await waitForProviderSend(sawTool.provider);
      sawTool.emitToolCall({ id: 'tool-ask-1', name: 'ask_question', status: 'running' });
      sawTool.emitToolCall({ id: 'tool-ask-1', name: 'ask_question', status: 'complete' });
      sawTool.emitComplete('请选择：\n1. A (Recommended)\n2. B');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(sawTool.provider.send).toHaveBeenCalledTimes(1);

      sawTool.runtime.send('Ask again directly complete', 'u2');
      await vi.waitFor(() => expect(sawTool.provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      sawTool.emitToolCall({ id: 'tool-ask-2', name: 'AskUserQuestion', status: 'complete' });
      sawTool.emitComplete('请选择：\n1. A (Recommended)\n2. B');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(sawTool.provider.send).toHaveBeenCalledTimes(2);
    } finally {
      await sawTool.runtime.kill();
    }

    // 3. Sub-session (`deck_sub_*`) must never auto-nudge
    const subSession = setupAskGuardRuntime('deck_sub_worker_1');
    await subSession.runtime.initialize({ sessionName: 'deck_sub_worker_1', sessionKey: 'deck_sub_worker_1' });
    try {
      subSession.runtime.send('Run step', 'u1');
      await waitForProviderSend(subSession.provider);
      subSession.emitComplete('请选择：\n1. A (Recommended)\n2. B');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(subSession.provider.send).toHaveBeenCalledTimes(1);
    } finally {
      await subSession.runtime.kill();
    }

    // 4. Non-empty pending queue drains normally without injecting an extra nudge
    const queuedTurn = setupAskGuardRuntime('deck_main_queued');
    await queuedTurn.runtime.initialize({ sessionName: 'deck_main_queued', sessionKey: 'deck_main_queued' });
    try {
      queuedTurn.runtime.send('First prompt', 'u1');
      await waitForProviderSend(queuedTurn.provider);
      queuedTurn.runtime.send('Second queued prompt', 'u2');
      queuedTurn.emitComplete('请选择：\n1. A (Recommended)\n2. B');
      await vi.waitFor(() => expect(queuedTurn.provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      const secondPayload = (queuedTurn.provider.send as ReturnType<typeof vi.fn>).mock.calls[1]?.[1];
      expect(secondPayload?.userMessage).toBe('Second queued prompt');
    } finally {
      await queuedTurn.runtime.kill();
    }

    // 5. peerAudit / delegationReply / supervisionReference turns never nudge
    const peerTurn = setupAskGuardRuntime('deck_main_peer_audit');
    await peerTurn.runtime.initialize({ sessionName: 'deck_main_peer_audit', sessionKey: 'deck_main_peer_audit' });
    try {
      peerTurn.runtime.send('Audit brief', 'u-audit', undefined, undefined, {
        peerAudit: { contractVersion: 'v1', attemptHash: 'abc' },
      });
      await waitForProviderSend(peerTurn.provider);
      peerTurn.emitComplete('请选择：\n1. A (Recommended)\n2. B');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(peerTurn.provider.send).toHaveBeenCalledTimes(1);
    } finally {
      await peerTurn.runtime.kill();
    }
  });

  it('excludes SYSTEM (cron), AGENT, runtime subagent wakes, and direct/appended shared participant turns without bypassing participant restrictions', async () => {
    const participantActor: SharedActorEnvelope = {
      actorUserId: 'guest-user-1',
      actorDisplayName: 'Guest',
      snapshot: {
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_main_shared' },
        effectiveRole: 'participant',
        historyCutoffAt: 0,
        nextCoverageRecheckAt: null,
        coveringShareIds: ['share-1'],
        primaryShareId: 'share-1',
        authorizedAt: 100,
      },
      primaryShareId: 'share-1',
      effectiveActorRole: 'participant',
      actionId: 'act-1',
      origin: 'shared-tab',
      authorizedAt: 100,
    };

    // 1. SYSTEM (cron) and AGENT deliveries neither nudge nor reset the exhausted user turn budget.
    const originGuard = setupAskGuardRuntime('deck_main_origin_guard');
    await originGuard.runtime.initialize({ sessionName: 'deck_main_origin_guard', sessionKey: 'deck_main_origin_guard' });
    try {
      // Fresh cron SYSTEM turn must NOT nudge even if it omits ask_question.
      originGuard.runtime.send('<imcodes-cron-control {"scheduleId":"job-1"}></imcodes-cron-control>', 'cron:job-1:1', undefined, undefined, {
        timelineCommitted: true,
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      });
      await waitForProviderSend(originGuard.provider);
      originGuard.emitComplete('我现在调用 ask_question。');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(originGuard.provider.send).toHaveBeenCalledTimes(1);

      // Fresh AGENT delivery must NOT nudge.
      originGuard.runtime.send('Agent handoff update', 'agent-msg-1', undefined, undefined, {
        messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT,
      });
      await vi.waitFor(() => expect(originGuard.provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      originGuard.emitComplete('请选择：\n1. A (Recommended)\n2. B');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(originGuard.provider.send).toHaveBeenCalledTimes(2);

      // Runtime internal subagent wake must NOT nudge.
      originGuard.runtime.send(
        'Background subagent completed',
        `${SDK_SUBAGENT_WAKE_CLIENT_MESSAGE_PREFIX}:wake-1`,
        undefined,
        undefined,
        { timelineCommitted: true, historyCommitted: true },
      );
      await vi.waitFor(() => expect(originGuard.provider.send).toHaveBeenCalledTimes(3), { timeout: 5_000 });
      originGuard.emitComplete('请选择：\n1. A (Recommended)\n2. B');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(originGuard.provider.send).toHaveBeenCalledTimes(3);

      // Exhaust interactive user turn budget (nudge #1 fires).
      originGuard.runtime.send('User interactive prompt', 'user-1');
      await vi.waitFor(() => expect(originGuard.provider.send).toHaveBeenCalledTimes(4), { timeout: 5_000 });
      originGuard.emitComplete('我现在调用 ask_question。');
      await vi.waitFor(() => expect(originGuard.provider.send).toHaveBeenCalledTimes(5), { timeout: 5_000 });
      // Nudged turn settles without calling ask_question.
      originGuard.emitComplete('请选择：\n1. A (Recommended)\n2. B');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(originGuard.provider.send).toHaveBeenCalledTimes(5);

      // A cron SYSTEM send afterwards MUST NOT reset _askQuestionNudgeUsedForTurn (nor nudge).
      originGuard.runtime.send('Scheduled follow-up', 'cron:job-1:2', undefined, undefined, {
        timelineCommitted: true,
        messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
      });
      await vi.waitFor(() => expect(originGuard.provider.send).toHaveBeenCalledTimes(6), { timeout: 5_000 });
      originGuard.emitComplete('我现在调用 ask_question。');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(originGuard.provider.send).toHaveBeenCalledTimes(6);
    } finally {
      await originGuard.runtime.kill();
    }

    // 2. Direct shared participant turn MUST NOT spawn an unrestricted follow-up turn.
    const directParticipant = setupAskGuardRuntime('deck_main_direct_participant');
    await directParticipant.runtime.initialize({ sessionName: 'deck_main_direct_participant', sessionKey: 'deck_main_direct_participant' });
    try {
      directParticipant.runtime.send('Participant asks options', 'part-1', undefined, undefined, {
        sharedActor: participantActor,
        sharedMachineAuthority: 'tok-part-1',
      });
      await waitForProviderSend(directParticipant.provider);
      expect((directParticipant.provider.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.participantRestricted).toBe(true);
      directParticipant.emitComplete('请选择：\n1. A (Recommended)\n2. B');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(directParticipant.provider.send).toHaveBeenCalledTimes(1);
    } finally {
      await directParticipant.runtime.kill();
    }

    // 3. Owner turn downgraded to mixed via appended / in-place participant MUST NOT spawn an unrestricted follow-up turn.
    const mixedParticipant = setupAskGuardRuntime('deck_main_mixed_participant');
    await mixedParticipant.runtime.initialize({ sessionName: 'deck_main_mixed_participant', sessionKey: 'deck_main_mixed_participant' });
    try {
      mixedParticipant.runtime.send('Owner starts turn', 'owner-1');
      await waitForProviderSend(mixedParticipant.provider);
      // In-place participant contribution makes the active turn `mixed` (`requiresSharedMachineAuthority() === true`).
      mixedParticipant.runtime.recordInPlaceAnswerOrigin({
        sharedActor: participantActor,
        sharedMachineAuthority: 'tok-part-inplace',
      });
      expect(mixedParticipant.runtime.requiresSharedMachineAuthority()).toBe(true);
      mixedParticipant.emitComplete('我现在调用 ask_question。');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(mixedParticipant.provider.send).toHaveBeenCalledTimes(1);
    } finally {
      await mixedParticipant.runtime.kill();
    }
  });

  it('does not nudge while native append admission is unsettled (both delivered and stale rejection paths)', async () => {
    // 1. Scheduled SYSTEM append still awaiting notifyActiveDelegation when active turn completes:
    //    must NOT fire auto-nudge before admission settles; stays clean once accepted.
    const acceptedCase = setupAskGuardRuntime('deck_main_unsettled_append_ok');
    let resolveAppendOk!: (value: typeof AGENT_DELEGATION_NOTIFICATION_RESULTS[keyof typeof AGENT_DELEGATION_NOTIFICATION_RESULTS]) => void;
    acceptedCase.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    acceptedCase.provider.notifyActiveDelegation = vi.fn(
      () => new Promise((resolve) => {
        resolveAppendOk = resolve;
      }),
    );
    await acceptedCase.runtime.initialize({ sessionName: 'deck_main_unsettled_append_ok', sessionKey: 'deck_main_unsettled_append_ok' });
    try {
      acceptedCase.runtime.send('Owner starts turn', 'owner-1');
      await waitForProviderSend(acceptedCase.provider);

      // Start an external native append (cron SYSTEM) whose notifyActiveDelegation receipt is delayed.
      const appendResult = await acceptedCase.runtime.appendExternalMessageToActiveTurn(
        '<imcodes-cron-control {"scheduleId":"job-1"}></imcodes-cron-control>',
        'cron:job-1:unsettled',
        undefined,
        undefined,
        {
          timelineCommitted: true,
          messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM,
          deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        },
      );
      expect(appendResult).toBe('queued');
      await vi.waitFor(() => expect(acceptedCase.provider.notifyActiveDelegation).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      // Turn completes while append is still in-flight -> auto-nudge MUST yield (no extra provider.send).
      acceptedCase.emitComplete('我现在调用 ask_question。');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(acceptedCase.provider.send).toHaveBeenCalledTimes(1);

      resolveAppendOk(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
      await vi.waitFor(() => expect(acceptedCase.runtime.pendingCount).toBe(0), { timeout: 5_000 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(acceptedCase.provider.send).toHaveBeenCalledTimes(1);
    } finally {
      await acceptedCase.runtime.kill();
    }

    // 2. When the unsettled native append is rejected as STALE after turn completion,
    //    auto-nudge stays suppressed and original queue-to-new-turn drain semantics proceed cleanly.
    const rejectedCase = setupAskGuardRuntime('deck_main_unsettled_append_stale');
    let resolveAppendStale!: (value: typeof AGENT_DELEGATION_NOTIFICATION_RESULTS[keyof typeof AGENT_DELEGATION_NOTIFICATION_RESULTS]) => void;
    rejectedCase.provider.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    rejectedCase.provider.notifyActiveDelegation = vi.fn(
      () => new Promise((resolve) => {
        resolveAppendStale = resolve;
      }),
    );
    await rejectedCase.runtime.initialize({ sessionName: 'deck_main_unsettled_append_stale', sessionKey: 'deck_main_unsettled_append_stale' });
    try {
      rejectedCase.runtime.send('Owner starts turn', 'owner-1');
      await waitForProviderSend(rejectedCase.provider);

      expect(rejectedCase.runtime.send('Follow-up user steer', 'steer-1')).toBe('queued');
      const appendPromise = rejectedCase.runtime.appendPendingMessagesToActiveTurn(
        ['steer-1'],
        'steer-1',
        undefined,
        { allowDispatchAsNewTurn: true },
      );
      await vi.waitFor(() => expect(rejectedCase.provider.notifyActiveDelegation).toHaveBeenCalledTimes(1), { timeout: 5_000 });

      rejectedCase.emitComplete('我现在调用 ask_question。');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(rejectedCase.provider.send).toHaveBeenCalledTimes(1);

      resolveAppendStale(AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE);
      expect(await appendPromise).toEqual({ status: 'dispatched_as_new_turn' });
      await vi.waitFor(() => expect(rejectedCase.provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      const secondPayload = (rejectedCase.provider.send as ReturnType<typeof vi.fn>).mock.calls[1]?.[1];
      expect(secondPayload?.userMessage).toBe('Follow-up user steer');
    } finally {
      await rejectedCase.runtime.kill();
    }
  });

  it('cancels un-admitted queued collab entries and releases root reservation on non-preserving kill(), while handoff preservation keeps collab lifecycle intact (Round 3 P0 #3)', async () => {
    clearAllResend();
    clearProcessSharedMachineAuthoritiesForTests();

    const sessionName = 'deck_collab_kill_brain';
    const setup1 = setupAskGuardRuntime(sessionName);
    let cancelledIds: string[] = [];
    let admittedIds: string[] = [];

    setCollabResendLifecycleHooks({
      onAdmitted: (id) => {
        admittedIds.push(id);
      },
      onCancelled: (id) => {
        cancelledIds.push(id);
      },
    });

    try {
      await setup1.runtime.initialize({ sessionName, sessionKey: sessionName });
      // Busy turn keeps incoming resend entry inside runtime._pendingMessages (`status = queued` without admitting):
      setup1.runtime.send('Owner turn running', 'owner-1');
      await waitForProviderSend(setup1.provider);

      // 1. Fresh/non-preserving kill of queued handoff entry (`resend -> runtime queued -> fresh kill`):
      reserveRootTreeTurn(sessionName, 'collab-kill-1:1');
      expect(isRootTreeTurnBusy(sessionName)).toBe(true);
      enqueueResend(sessionName, {
        text: 'collab queued before fresh kill',
        commandId: 'cmd-kill-1',
        clientMessageId: 'cmd-kill-1',
        collabMessageId: 'collab-kill-1',
        sharedActor: {
          actorUserId: 'user-bob',
          displayName: 'Bob',
          effectiveActorRole: 'participant',
          actionId: 'collab-collab-kill-1',
        },
        sharedMachineAuthority: 'trg_kill_1',
        queuedAt: Date.now(),
      });
      await drainResend(sessionName, (entry, ownership) => deliverTransportResendEntry(setup1.runtime, entry, ownership));
      expect(setup1.runtime.pendingCount).toBe(1);
      expect(getResendEntries(sessionName)).toHaveLength(0);
      expect(hasPendingCollabQueueDelivery('collab-kill-1')).toBe(true);

      await setup1.runtime.kill(); // Non-preserving (fresh relaunch / reset)
      expect(cancelledIds).toEqual(['collab-kill-1']);
      expect(admittedIds).toEqual([]);
      expect(hasPendingCollabQueueDelivery('collab-kill-1')).toBe(false);

      // 2. Preserving kill (`preserveTransportRuntimeQueuesToResend` + `kill({ preserveTransportQueue: true })`)
      //    preserves un-leased collab pending entries with collabMessageId intact while cancelling un-preserved handoff_inflight pending entries:
      cancelledIds = [];
      admittedIds = [];
      const setup2 = setupAskGuardRuntime(sessionName);
      await setup2.runtime.initialize({ sessionName, sessionKey: sessionName });
      setup2.runtime.send('Owner turn running 2', 'owner-2');
      await waitForProviderSend(setup2.provider);

      // Enqueue & lease an un-preserved handoff_inflight entry (`collab-unpres-1`), which preservation skips:
      enqueueResend(sessionName, {
        text: 'handoff unpreserved collab',
        commandId: 'cmd-unpres-1',
        clientMessageId: 'cmd-unpres-1',
        collabMessageId: 'collab-unpres-1',
        sharedActor: {
          actorUserId: 'user-bob',
          displayName: 'Bob',
          effectiveActorRole: 'participant',
          actionId: 'collab-collab-unpres-1',
        },
        sharedMachineAuthority: 'trg_unpres_1',
        queuedAt: Date.now(),
      });
      await drainResend(sessionName, (entry, ownership) => deliverTransportResendEntry(setup2.runtime, entry, ownership));

      // Queue direct pending collab entry inside runtime2 while turn 2 is active (status = queued -> preserved):
      expect(setup2.runtime.send('Direct pending collab preserved', 'cmd-pres-1', undefined, undefined, {
        collabMessageId: 'collab-pres-1',
        sharedActor: {
          actorUserId: 'user-bob',
          displayName: 'Bob',
          effectiveActorRole: 'participant',
          actionId: 'collab-collab-pres-1',
        },
        sharedMachineAuthority: 'trg_pres_1',
      })).toBe('queued');

      const preserved = preserveTransportRuntimeQueuesToResend(sessionName, setup2.runtime);
      expect(preserved.preservedCount).toBeGreaterThanOrEqual(1);
      expect(getResendEntries(sessionName).some((e) => e.collabMessageId === 'collab-pres-1')).toBe(true);
      expect(getResendEntries(sessionName).some((e) => e.collabMessageId === 'collab-unpres-1')).toBe(false);

      await setup2.runtime.kill({ preserveTransportQueue: true });
      // Must cancel ONLY the un-preserved handoff entry, keeping preserved collab entry alive!
      expect(cancelledIds).toEqual(['collab-unpres-1']);
      expect(hasPendingCollabQueueDelivery('collab-unpres-1')).toBe(false);
      expect(hasPendingCollabQueueDelivery('collab-pres-1')).toBe(true);

      // Replacement runtime receives preserved entry with collabMessageId intact:
      const setup3 = setupAskGuardRuntime(sessionName);
      setup3.runtime.onTurnAdmitted = (origins) => {
        for (const o of origins) {
          if (o.collabMessageId) admittedIds.push(o.collabMessageId);
        }
        return 1;
      };
      await setup3.runtime.initialize({ sessionName, sessionKey: sessionName });
      await drainResend(sessionName, (entry, ownership) => deliverTransportResendEntry(setup3.runtime, entry, ownership));
      await vi.waitFor(() => expect(admittedIds).toContain('collab-pres-1'), { timeout: 5_000 });
      await setup3.runtime.kill();
    } finally {
      setCollabResendLifecycleHooks(null);
      clearAllResend();
      clearProcessSharedMachineAuthoritiesForTests();
    }
  });

  it('injects BYOK OCU web-search guidance into assembled sessionSystemText when ccPreset is active and drops it when cleared', async () => {
    const { BYOK_OCU_WEB_SEARCH_GUIDANCE } = await import('../../shared/cc-presets.js');
    const provider = makeProvider();
    provider.refreshSessionSystemText = vi.fn();
    let complete: ((id: string, message: AgentMessage) => void) | undefined;
    provider.onComplete = (cb) => { complete = cb; return () => undefined; };
    const runtime = new TransportSessionRuntime(provider, 'deck_byok_search_test');
    try {
      await runtime.initialize({
        sessionKey: 'deck_byok_search_test',
        sessionName: 'deck_byok_search_test',
        ccPreset: 'MiniMax',
      });
      runtime.send('check web', 'cmd-byok-1');
      await waitForProviderSend(provider);
      const firstPayload = vi.mocked(provider.send).mock.calls[0][1] as { sessionSystemText?: string };
      expect(firstPayload.sessionSystemText).toContain(BYOK_OCU_WEB_SEARCH_GUIDANCE);
      complete?.('provider-session-1', {
        id: 'done-1',
        sessionId: 'provider-session-1',
        kind: 'text',
        role: 'assistant',
        content: 'ok',
        timestamp: Date.now(),
        status: 'complete',
      });
      await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));

      // Clearing ccPreset stops injecting the guidance and refreshes provider system text.
      vi.mocked(provider.send).mockClear();
      runtime.setCcPreset(null);
      expect(provider.refreshSessionSystemText).toHaveBeenCalledWith('provider-session-1');
      runtime.send('native turn', 'cmd-byok-2');
      await waitForProviderSend(provider);
      const secondPayload = vi.mocked(provider.send).mock.calls[0][1] as { sessionSystemText?: string };
      expect(secondPayload.sessionSystemText ?? '').not.toContain(BYOK_OCU_WEB_SEARCH_GUIDANCE);
      complete?.('provider-session-1', {
        id: 'done-2',
        sessionId: 'provider-session-1',
        kind: 'text',
        role: 'assistant',
        content: 'ok',
        timestamp: Date.now(),
        status: 'complete',
      });
      await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));
    } finally {
      await runtime.kill();
    }
  });

  it('cancelPendingAskQuestion clears agy-sdk native pending question, drains queued messages, and refuses stale/empty ids', async () => {
    let pendingNativeQuestion = true;
    const baseProvider = makeProvider();
    let onToolCallCb: ((sid: string, e: ToolCallEvent) => void) | undefined;
    const provider: TransportProvider = {
      ...baseProvider,
      id: AGY_SDK_PROVIDER_ID,
      onToolCall: (cb) => { onToolCallCb = cb; return () => undefined; },
      hasPendingQuestion: vi.fn(() => pendingNativeQuestion),
      getActiveWorkSnapshot: () => ({
        activeWorkCount: pendingNativeQuestion ? 1 : 0,
        blockingWorkCount: pendingNativeQuestion ? 1 : 0,
        backgroundWorkCount: 0,
        busyReasons: pendingNativeQuestion ? ['provider_wait'] : [],
        activeToolCount: 0,
      }),
      cancel: vi.fn(async () => {
        pendingNativeQuestion = false;
      }),
    };
    const runtime = new TransportSessionRuntime(provider, 'deck_agy_cancel_ask');
    try {
      await runtime.initialize({
        sessionKey: 'deck_agy_cancel_ask',
        sessionName: 'deck_agy_cancel_ask',
        cwd: '/tmp/deck_agy_cancel_ask',
      });
      // Simulate open ask_question tool call on agy-sdk.
      const providerSid = runtime.providerSessionId!;
      onToolCallCb?.(providerSid, {
        id: 'tu-agy-1',
        name: 'ask_question',
        input: { questions: [{ question: 'Proceed?' }] },
        status: 'running',
      });
      expect(runtime.hasPendingAskQuestion()).toBe(true);

      // Queue an ordinary message while pending question is open -> must stay queued!
      expect(runtime.send('follow-up message', 'cmd-queued-1')).toBe('queued');
      expect(provider.send).not.toHaveBeenCalled();

      // Stale / mismatched toolUseId or empty target MUST NOT cancel or drain.
      expect(await runtime.cancelPendingAskQuestion({ toolUseId: 'tu-old' })).toBe(ASK_CANCEL_OUTCOMES.MISMATCH);
      expect(await runtime.cancelPendingAskQuestion({})).toBe(ASK_CANCEL_OUTCOMES.MISMATCH);
      expect(runtime.hasPendingAskQuestion()).toBe(true);
      expect(provider.cancel).not.toHaveBeenCalled();
      expect(provider.send).not.toHaveBeenCalled();

      // Matching toolUseId cancels pending question, clears hasPendingAskQuestion, and drains queued message.
      expect(await runtime.cancelPendingAskQuestion({
        toolUseId: 'tu-agy-1',
        latestQuestion: { key: 'tu-agy-1', toolUseId: 'tu-agy-1', eventId: 'evt-agy-1' },
      })).toBe(ASK_CANCEL_OUTCOMES.CANCELLED);
      expect(provider.cancel).toHaveBeenCalledWith(providerSid, { origin: PROVIDER_CANCEL_ORIGINS.USER });
      expect(runtime.hasPendingAskQuestion()).toBe(false);
      await waitForProviderSend(provider);
      expect(provider.send).toHaveBeenCalledTimes(1);

      // Repeating cancel is an idempotent no_pending no-op and does not interrupt the newly drained turn.
      expect(await runtime.cancelPendingAskQuestion({ toolUseId: 'tu-agy-1' })).toBe(ASK_CANCEL_OUTCOMES.NO_PENDING);
      expect(provider.cancel).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.kill();
    }
  });

  it('cancelPendingAskQuestion matches eventId-only requests through latestQuestion binding and rejects stale/conflicting eventIds', async () => {
    let pendingNativeQuestion = true;
    const baseProvider = makeProvider();
    let onToolCallCb: ((sid: string, e: ToolCallEvent) => void) | undefined;
    const provider: TransportProvider = {
      ...baseProvider,
      id: AGY_SDK_PROVIDER_ID,
      onToolCall: (cb) => { onToolCallCb = cb; return () => undefined; },
      hasPendingQuestion: vi.fn(() => pendingNativeQuestion),
      getActiveWorkSnapshot: () => ({
        activeWorkCount: pendingNativeQuestion ? 1 : 0,
        blockingWorkCount: pendingNativeQuestion ? 1 : 0,
        backgroundWorkCount: 0,
        busyReasons: pendingNativeQuestion ? ['provider_wait'] : [],
        activeToolCount: 0,
      }),
      cancel: vi.fn(async () => {
        pendingNativeQuestion = false;
      }),
    };
    const runtime = new TransportSessionRuntime(provider, 'deck_agy_event_cancel');
    try {
      await runtime.initialize({
        sessionKey: 'deck_agy_event_cancel',
        sessionName: 'deck_agy_event_cancel',
        cwd: '/tmp/deck_agy_event_cancel',
      });
      const providerSid = runtime.providerSessionId!;
      onToolCallCb?.(providerSid, {
        id: 'tu-live-2',
        name: 'ask_question',
        input: { questions: [{ question: 'Proceed?' }] },
        status: 'running',
      });
      expect(runtime.send('queued after event cancel', 'cmd-evt-q')).toBe('queued');

      // 1. Stale event-only binding MUST NOT cancel newer open ask tool tu-live-2.
      expect(await runtime.cancelPendingAskQuestion({
        eventId: 'evt-old',
        latestQuestion: { key: 'event:evt-old', eventId: 'evt-old' },
      })).toBe(ASK_CANCEL_OUTCOMES.MISMATCH);
      expect(provider.cancel).not.toHaveBeenCalled();

      // 2. Conflicting toolUseId + eventId against latest binding MUST return mismatch.
      expect(await runtime.cancelPendingAskQuestion({
        toolUseId: 'tu-live-2',
        eventId: 'evt-wrong',
        latestQuestion: { key: 'tu-live-2', toolUseId: 'tu-live-2', eventId: 'evt-live-2' },
      })).toBe(ASK_CANCEL_OUTCOMES.MISMATCH);
      expect(provider.cancel).not.toHaveBeenCalled();

      // 3. eventId-only request linked to current toolUseId via latestQuestion cancels cleanly and drains queue.
      expect(await runtime.cancelPendingAskQuestion({
        eventId: 'evt-live-2',
        latestQuestion: { key: 'tu-live-2', toolUseId: 'tu-live-2', eventId: 'evt-live-2' },
      })).toBe(ASK_CANCEL_OUTCOMES.CANCELLED);
      expect(runtime.hasPendingAskQuestion()).toBe(false);
      await waitForProviderSend(provider);
      expect(provider.send).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.kill();
    }
  });

  it('cancelPendingAskQuestion waits for blocking cancelAndWait settlement before draining queued work and serializes overlapping cancel/answer', async () => {
    const baseProvider = makeProvider();
    const registry = new PendingQuestionRegistry<string>();
    let resolveStopTask!: () => void;
    const stopTaskDone = new Promise<void>((resolve) => { resolveStopTask = resolve; });
    const cancelAndWait = vi.fn(async (sid: string) => {
      // Simulate Claude SDK: synchronously release question, then wait for stopTask/interrupt before query ends.
      registry.release(sid);
      await stopTaskDone;
    });
    const provider: TransportProvider = {
      ...baseProvider,
      id: 'claude-code-sdk',
      send: vi.fn(() => new Promise<void>(() => {})),
      hasPendingQuestion: vi.fn((sid: string, expected?: string) => registry.has(sid, expected)),
      resolvePendingQuestion: vi.fn((sid: string, answer: string, expected?: string) => registry.resolveIfMatches(sid, answer, expected)),
      cancelAndWait,
      cancel: vi.fn(async (sid: string) => {
        registry.release(sid);
      }),
    };
    const runtime = new TransportSessionRuntime(provider, 'deck_claude_handoff');
    try {
      await runtime.initialize({
        sessionKey: 'deck_claude_handoff',
        sessionName: 'deck_claude_handoff',
        cwd: '/tmp/deck_claude_handoff',
      });
      const providerSid = runtime.providerSessionId!;

      // Start a real active turn that pauses on AskUserQuestion so _activeTurn & _activeDispatchProviderStarted are true.
      expect(runtime.send('initial turn asking question', 'cmd-init-q')).toBe('sent');
      await waitForProviderSend(provider);
      const waitPromise = registry.wait(providerSid, {
        timeoutMs: 5_000,
        fallback: 'cancelled',
        toolUseId: 'tu-handoff-1',
      });
      expect(runtime.hasPendingAskQuestion()).toBe(true);
      expect(runtime.send('next turn after stopTask', 'cmd-handoff-q')).toBe('queued');
      expect(provider.send).toHaveBeenCalledTimes(1);

      const claimedKeys: string[] = [];
      const firstCancel = runtime.cancelPendingAskQuestion({
        toolUseId: 'tu-handoff-1',
        onClaimed: (key) => claimedKeys.push(key),
      });

      // Wait until cancelAndWait has started and released the registry, while stopTask is still pending.
      await vi.waitFor(() => expect(registry.has(providerSid)).toBe(false));
      expect(claimedKeys).toEqual(['tu-handoff-1']);
      expect(cancelAndWait).toHaveBeenCalledTimes(1);

      // CRITICAL: While stopTask/interrupt is still in flight, queued message MUST NOT be dispatched yet!
      await new Promise((r) => setTimeout(r, 25));
      expect(provider.send).toHaveBeenCalledTimes(1);

      // Overlapping second cancel while first is in flight returns no_pending without calling cancel again.
      expect(await runtime.cancelPendingAskQuestion({ toolUseId: 'tu-handoff-1' })).toBe(ASK_CANCEL_OUTCOMES.NO_PENDING);
      expect(cancelAndWait).toHaveBeenCalledTimes(1);
      expect(provider.cancel).not.toHaveBeenCalled();

      // Overlapping answer cannot steer the already-released question.
      expect(provider.resolvePendingQuestion!(providerSid, 'late answer', 'tu-handoff-1')).toBe('no_pending');

      // Once old query cleanup finishes, cancel resolves and queued message drains cleanly!
      resolveStopTask();
      expect(await firstCancel).toBe(ASK_CANCEL_OUTCOMES.CANCELLED);
      await expect(waitPromise).resolves.toBe('cancelled');
      await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      const secondCallArg = vi.mocked(provider.send).mock.calls[1]![1];
      expect(typeof secondCallArg === 'string' ? secondCallArg : JSON.stringify(secondCallArg)).toContain('next turn after stopTask');
    } finally {
      resolveStopTask?.();
      await runtime.kill();
    }
  });

  it('cancelPendingAskQuestion clears blocking PendingQuestionRegistry question and drains queued messages while refusing stale ids', async () => {
    const baseProvider = makeProvider();
    const registry = new PendingQuestionRegistry<string>();
    const provider: TransportProvider = {
      ...baseProvider,
      id: 'claude-code-sdk',
      hasPendingQuestion: vi.fn((sid: string, expected?: string) => registry.has(sid, expected)),
      resolvePendingQuestion: vi.fn((sid: string, answer: string, expected?: string) => registry.resolveIfMatches(sid, answer, expected)),
      cancel: vi.fn(async (sid: string) => {
        registry.release(sid);
      }),
    };
    const runtime = new TransportSessionRuntime(provider, 'deck_blocking_cancel_ask');
    try {
      await runtime.initialize({
        sessionKey: 'deck_blocking_cancel_ask',
        sessionName: 'deck_blocking_cancel_ask',
        cwd: '/tmp/deck_blocking_cancel_ask',
      });
      const providerSid = runtime.providerSessionId!;
      const waitPromise = registry.wait(providerSid, {
        timeoutMs: 5_000,
        fallback: 'cancelled',
        toolUseId: 'tu-block-2',
      });
      expect(runtime.hasPendingAskQuestion()).toBe(true);
      expect(runtime.send('after cancel', 'cmd-queued-block')).toBe('queued');
      expect(provider.send).not.toHaveBeenCalled();

      // Stale toolUseId must fail closed with mismatch without releasing Q2.
      expect(await runtime.cancelPendingAskQuestion({ toolUseId: 'tu-block-1' })).toBe(ASK_CANCEL_OUTCOMES.MISMATCH);
      expect(registry.has(providerSid, 'tu-block-2')).toBe(true);
      expect(provider.cancel).not.toHaveBeenCalled();

      // Matching toolUseId releases Q2 and drains the queued message.
      expect(await runtime.cancelPendingAskQuestion({ toolUseId: 'tu-block-2' })).toBe(ASK_CANCEL_OUTCOMES.CANCELLED);
      await expect(waitPromise).resolves.toBe('cancelled');
      expect(registry.has(providerSid)).toBe(false);
      expect(runtime.hasPendingAskQuestion()).toBe(false);
      await waitForProviderSend(provider);
      expect(provider.send).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.kill();
    }
  });

  it('recognizes wrapped call_mcp_tool(ask_user) in _openTools, cancels after tool row closed, waits for cancelAndWait on non-blocking providers, and rejects stale ids', async () => {
    const baseProvider = makeProvider();
    let emitTool!: (sid: string, tool: any) => void;
    let emitComplete!: (sid: string, msg: any) => void;
    let resolveStop!: () => void;
    let stopResolved = false;
    const cancelAndWait = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveStop = () => {
          stopResolved = true;
          resolve();
        };
      });
    });
    const sendCalls: Array<{ text: string; stopResolvedAtSend: boolean }> = [];
    const provider: TransportProvider = {
      ...baseProvider,
      id: 'agy-sdk',
      onToolCall: vi.fn((cb) => { emitTool = cb; return () => {}; }),
      onComplete: vi.fn((cb) => { emitComplete = cb; return () => {}; }),
      send: vi.fn(async (_sid: string, text: string) => {
        sendCalls.push({ text: typeof text === 'string' ? text : JSON.stringify(text), stopResolvedAtSend: stopResolved });
      }),
      cancel: vi.fn(async () => {}),
      cancelAndWait,
    };

    const runtime = new TransportSessionRuntime(provider, 'deck_agy_wrapped_ask');
    try {
      await runtime.initialize({
        sessionKey: 'deck_agy_wrapped_ask',
        sessionName: 'deck_agy_wrapped_ask',
        cwd: '/tmp/deck_agy_wrapped_ask',
      });
      const providerSid = runtime.providerSessionId!;

      // Turn 1 starts and surfaces a wrapped call_mcp_tool(ask_user) tool call.
      expect(runtime.send('start turn 1', 'cmd-t1')).toBe('sent');
      await waitForProviderSend(provider);
      emitTool(providerSid, {
        id: 'tu-wrapped-1',
        name: 'call_mcp_tool',
        status: 'running',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: { questions: [{ question: 'Proceed?' }] },
        },
      });
      expect(runtime.hasPendingAskQuestion()).toBe(true);

      // Even after the wrapped ask tool row transitions to complete, the active turn is still stuck running.
      emitTool(providerSid, {
        id: 'tu-wrapped-1',
        name: 'call_mcp_tool',
        status: 'complete',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: { questions: [{ question: 'Proceed?' }] },
        },
      });
      expect(runtime.hasPendingAskQuestion()).toBe(false);

      // User queues a follow-up message while turn 1 is still stuck.
      expect(runtime.send('queued after cancel', 'cmd-t2')).toBe('queued');
      expect(provider.send).toHaveBeenCalledTimes(1);

      // A stale question id from an earlier turn must still be rejected.
      expect(await runtime.cancelPendingAskQuestion({ toolUseId: 'tu-stale-0' })).toBe(ASK_CANCEL_OUTCOMES.MISMATCH);
      expect(cancelAndWait).not.toHaveBeenCalled();

      // Matching ask.cancel must cancel the active turn AND wait for cancelAndWait BEFORE draining cmd-t2!
      const cancelPromise = runtime.cancelPendingAskQuestion({ toolUseId: 'tu-wrapped-1' });
      await vi.waitFor(() => expect(cancelAndWait).toHaveBeenCalledTimes(1));
      expect(sendCalls).toHaveLength(1);

      resolveStop();
      expect(await cancelPromise).toBe(ASK_CANCEL_OUTCOMES.CANCELLED);
      await vi.waitFor(() => expect(sendCalls).toHaveLength(2));
      expect(sendCalls[1]!.text).toContain('queued after cancel');
      expect(sendCalls[1]!.stopResolvedAtSend).toBe(true);

      emitComplete(providerSid, { id: 'm2', role: 'assistant', content: 'done', timestamp: Date.now() });
    } finally {
      resolveStop?.();
      await runtime.kill();
    }
  });

  it.each(['running', 'complete'] as const)(
    'prevents stale q1 duplicate %s or failed empty q2 error from cancelling turn 2, while enforcing same-turn q2 supersession',
    async (replayStatus) => {
      const baseProvider = makeProvider();
      let emitTool!: (sid: string, tool: any) => void;
      let emitComplete!: (sid: string, msg: any) => void;
      const cancelAndWait = vi.fn(async () => {});
      const provider: TransportProvider = {
        ...baseProvider,
        id: 'agy-sdk',
        onToolCall: vi.fn((cb) => { emitTool = cb; return () => {}; }),
        onComplete: vi.fn((cb) => { emitComplete = cb; return () => {}; }),
        send: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
        cancelAndWait,
      };

      const runtime = new TransportSessionRuntime(provider, `deck_stale_q1_two_turns_${replayStatus}`);
      try {
        await runtime.initialize({
          sessionKey: `deck_stale_q1_two_turns_${replayStatus}`,
          sessionName: `deck_stale_q1_two_turns_${replayStatus}`,
          cwd: `/tmp/deck_stale_q1_two_turns_${replayStatus}`,
        });
        const providerSid = runtime.providerSessionId!;

        // Turn 1 surfaces q1/e1 (running -> complete) and finishes cleanly.
        expect(runtime.isIdleForAskCancel()).toBe(true);
        expect(runtime.send('turn 1', 'cmd-t1')).toBe('sent');
        expect(runtime.isIdleForAskCancel()).toBe(false);
        await waitForProviderSend(provider);
        emitTool(providerSid, {
          id: 'q1',
          name: 'AskUserQuestion',
          status: 'running',
          input: { questions: [{ question: 'First?' }] },
        });
        expect(runtime.isIdleForAskCancel()).toBe(false);
        emitTool(providerSid, {
          id: 'q1',
          name: 'AskUserQuestion',
          status: 'complete',
          input: { questions: [{ question: 'First?' }] },
        });
        emitComplete(providerSid, { id: 'm1', role: 'assistant', content: 'done 1', timestamp: Date.now() });
        expect(runtime.isIdleForAskCancel()).toBe(true);

        // Turn 2 starts (no question surfaced in Turn 2).
        expect(runtime.send('turn 2', 'cmd-t2')).toBe('sent');
        await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2));
        const staleLatest = { key: 'q1', toolUseId: 'q1', eventId: 'e1' };

        // (a) Late duplicate q1 running/complete arriving in Turn 2 must NOT create a ghost open row or cancel Turn 2.
        emitTool(providerSid, {
          id: 'q1',
          name: 'AskUserQuestion',
          status: replayStatus,
          input: { questions: [{ question: 'First?' }] },
        });
        expect(runtime.hasPendingAskQuestion()).toBe(false);
        expect((runtime as any)._openTools.has('q1')).toBe(false);
        expect(await runtime.cancelPendingAskQuestion({
          toolUseId: 'q1',
          eventId: 'e1',
          latestQuestion: staleLatest,
        })).toBe(ASK_CANCEL_OUTCOMES.NO_PENDING);
        expect(cancelAndWait).not.toHaveBeenCalled();

        // (b) Failed/empty q2 error in Turn 2 (even after empty running) must NOT authorize cancelling Turn 2 with stale q1 latest.
        emitTool(providerSid, {
          id: 'q2-err',
          name: 'AskUserQuestion',
          status: 'running',
          input: {},
        });
        emitTool(providerSid, {
          id: 'q2-err',
          name: 'AskUserQuestion',
          status: 'error',
          input: {},
        });
        expect(await runtime.cancelPendingAskQuestion({
          toolUseId: 'q1',
          eventId: 'e1',
          latestQuestion: staleLatest,
        })).toBe(ASK_CANCEL_OUTCOMES.NO_PENDING);
        expect(cancelAndWait).not.toHaveBeenCalled();

        // (c) Same-turn new questions q2 -> q3 supersede each other: cancelling q2 fails MISMATCH, cancelling q3 succeeds.
        emitTool(providerSid, {
          id: 'q2',
          name: 'AskUserQuestion',
          status: 'complete',
          input: { questions: [{ question: 'Second?' }] },
        });
        emitTool(providerSid, {
          id: 'q3',
          name: 'AskUserQuestion',
          status: 'complete',
          input: { questions: [{ question: 'Third?' }] },
        });
        const latestQ3 = { key: 'q3', toolUseId: 'q3', eventId: 'e3' };
        expect(await runtime.cancelPendingAskQuestion({
          toolUseId: 'q2',
          eventId: 'e2',
          latestQuestion: latestQ3,
        })).toBe(ASK_CANCEL_OUTCOMES.MISMATCH);
        expect(cancelAndWait).not.toHaveBeenCalled();

        expect(await runtime.cancelPendingAskQuestion({
          toolUseId: 'q3',
          eventId: 'e3',
          latestQuestion: latestQ3,
        })).toBe(ASK_CANCEL_OUTCOMES.CANCELLED);
        expect(cancelAndWait).toHaveBeenCalledTimes(1);
      } finally {
        await runtime.kill();
      }
    },
  );

  it('keeps surfaced ACP ask_question cancellable after generic tool error (aborted) and drains pre-queued message, while still rejecting empty errors', async () => {
    const baseProvider = makeProvider();
    let emitTool!: (sid: string, tool: any) => void;
    let emitComplete!: (sid: string, msg: any) => void;
    let resolveCancel!: () => void;
    const sentTexts: string[] = [];
    const cancelAndWait = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveCancel = resolve;
      });
    });
    const provider: TransportProvider = {
      ...baseProvider,
      id: 'agy-sdk',
      onToolCall: vi.fn((cb) => { emitTool = cb; return () => {}; }),
      onComplete: vi.fn((cb) => { emitComplete = cb; return () => {}; }),
      send: vi.fn(async (_sid: string, payload: unknown) => {
        const text = typeof payload === 'string'
          ? payload
          : typeof (payload as { userMessage?: unknown })?.userMessage === 'string'
            ? (payload as { userMessage: string }).userMessage
            : String(payload);
        sentTexts.push(text);
      }),
      cancel: vi.fn(async () => {}),
      cancelAndWait,
    };

    const runtime = new TransportSessionRuntime(provider, 'deck_acp_gen_err_cancel');
    try {
      await runtime.initialize({
        sessionKey: 'deck_acp_gen_err_cancel',
        sessionName: 'deck_acp_gen_err_cancel',
        cwd: '/tmp/deck_acp_gen_err_cancel',
      });
      const providerSid = runtime.providerSessionId!;

      // Turn 1: Run ask_question surfaced while running, then generic tool error (aborted) closes row
      // (matching transport-relay promoting the card to nonBlocking=true on the same eventId).
      expect(runtime.send('turn 1', 'cmd-t1')).toBe('sent');
      await waitForProviderSend(provider);
      emitTool(providerSid, {
        id: 'acp-gen-err',
        name: 'Run ask_question',
        status: 'running',
        input: { question: 'Generic error?', options: ['Retry'] },
      });
      // Streaming running update for the same open tool in this turn stays allowed.
      emitTool(providerSid, {
        id: 'acp-gen-err',
        name: 'Run ask_question',
        status: 'running',
        input: { question: 'Generic error?', options: ['Retry', 'Abort'] },
      });
      expect(runtime.hasPendingAskQuestion()).toBe(true);

      emitTool(providerSid, {
        id: 'acp-gen-err',
        name: 'tool',
        status: 'error',
        output: 'aborted',
      });
      // Duplicate error frame must NOT drop the surfaced question's cancellation binding.
      emitTool(providerSid, {
        id: 'acp-gen-err',
        name: 'tool',
        status: 'error',
        output: 'aborted',
      });
      expect((runtime as any)._openTools.has('acp-gen-err')).toBe(false);

      // Pre-queue the next user message while the turn is still running.
      expect(runtime.send('queued after aborted tool row', 'cmd-q1')).toBe('queued');
      expect(sentTexts).toEqual(['turn 1']);

      const cancelPromise = runtime.cancelPendingAskQuestion({
        toolUseId: 'acp-gen-err',
        eventId: 'evt-gen-err',
        latestQuestion: { key: 'acp-gen-err', toolUseId: 'acp-gen-err', eventId: 'evt-gen-err' },
      });
      await vi.waitFor(() => expect(cancelAndWait).toHaveBeenCalledTimes(1));
      // Must NOT dispatch queued message before physical stop confirmation.
      expect(sentTexts).toEqual(['turn 1']);
      resolveCancel();
      expect(await cancelPromise).toBe(ASK_CANCEL_OUTCOMES.CANCELLED);

      await vi.waitFor(() => expect(sentTexts).toEqual(['turn 1', 'queued after aborted tool row']));
      emitComplete(providerSid, { id: 'm2', role: 'assistant', content: 'done 2', timestamp: Date.now() });

      // Turn 2: stale acp-gen-err running/error replay must NOT resurrect cancellation for Turn 2.
      expect(runtime.send('turn 2', 'cmd-t2')).toBe('sent');
      await vi.waitFor(() => expect(sentTexts).toHaveLength(3));
      emitTool(providerSid, {
        id: 'acp-gen-err',
        name: 'Run ask_question',
        status: 'running',
        input: { question: 'Generic error?', options: ['Retry'] },
      });
      emitTool(providerSid, {
        id: 'empty-err',
        name: 'AskUserQuestion',
        status: 'error',
        input: {},
      });
      expect((runtime as any)._openTools.has('acp-gen-err')).toBe(false);
      expect(await runtime.cancelPendingAskQuestion({
        toolUseId: 'acp-gen-err',
        eventId: 'evt-gen-err',
        latestQuestion: { key: 'acp-gen-err', toolUseId: 'acp-gen-err', eventId: 'evt-gen-err' },
      })).toBe(ASK_CANCEL_OUTCOMES.NO_PENDING);
      expect(cancelAndWait).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.kill();
    }
  });
});
