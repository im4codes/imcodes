import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QUICK_COLLAB_LIMITS } from '../../shared/quick-collab-agents.js';
import type { TransportProvider } from '../../src/agent/transport-provider.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import {
  __resetQuickCollabDaemonStateForTests,
  activateQuickCollabMirrorTurn,
  bindQuickCollabMirrorBatch,
  deliverQuickCollabPayload,
  getPendingMirrorReplyRetryCount,
  getPendingQuickCollabMirrorCount,
  handleQuickCollabTimelineEvent,
  quickCollabDispatchMessageId,
  registerWaitingQuickCollabMirror,
  setQuickCollabMirrorHookDepsForTests,
  settleQuickCollabMirrorBatch,
} from '../../src/daemon/quick-collab.js';

function makeSession(name: string): SessionRecord {
  return {
    name,
    projectName: 'cd',
    role: 'brain',
    agentType: 'claude-code',
    projectDir: '/tmp/cd',
    state: 'idle',
    restarts: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('Quick-Collab concurrent mirrors & loop-free self-host wakeups', () => {
  beforeEach(() => {
    __resetQuickCollabDaemonStateForTests();
  });

  it('keeps concurrent back-to-back active mirrors without overwriting, clears on unrelated turn, and skips self-mirror for fanin:/host-relay:', async () => {
    const mirrorCalls: Array<{ messageId: string; replyText: string }> = [];
    const target = makeSession('deck_cd_brain');
    const host = makeSession('deck_host_brain');
    const deps = {
      getSession: (name: string) => (name === target.name ? target : name === host.name ? host : null),
      dispatchMessage: vi.fn().mockResolvedValue('sent'),
      loadCredential: async () => ({ serverId: 'srv-1', serverUrl: 'https://im.example', token: 'tok' }),
      fetchImpl: vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/mirror-reply') && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { messageId: string; replyText: string };
          mirrorCalls.push({ messageId: parsed.messageId, replyText: parsed.replyText });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      now: () => 10_000,
    };

    const makeMsg = (messageId: string, body: string, overrides: Record<string, unknown> = {}) => ({
      messageId,
      correlationId: `qcc_${messageId}`,
      originServerId: 'srv-host',
      originServerName: 'host',
      originSessionKey: 'deck_host_brain',
      originAlias: 'host',
      targetServerId: 'srv-1',
      targetSessionKey: 'deck_cd_brain',
      targetKind: 'main' as const,
      targetAlias: 'cd',
      body,
      hopCount: 1 as const,
      expiresAt: 100_000,
      createdAt: 10_000,
      ...overrides,
    });

    // Two quick-collab messages arrive back-to-back and both activate before idle
    expect(await deliverQuickCollabPayload(makeMsg('qcm_par_1', 'first msg'), deps)).toBe('delivered');
    expect(await deliverQuickCollabPayload(makeMsg('qcm_par_2', 'second msg'), deps)).toBe('delivered');
    handleQuickCollabTimelineEvent({ sessionId: 'deck_cd_brain', type: 'user.message', payload: { clientMessageId: quickCollabDispatchMessageId('qcm_par_1') } } as any, deps);
    handleQuickCollabTimelineEvent({ sessionId: 'deck_cd_brain', type: 'user.message', payload: { clientMessageId: quickCollabDispatchMessageId('qcm_par_2') } } as any, deps);
    expect(getPendingQuickCollabMirrorCount('deck_cd_brain')).toBe(2);

    handleQuickCollabTimelineEvent({ sessionId: 'deck_cd_brain', type: 'assistant.text', payload: { text: 'combined answer', streaming: false } } as any, deps);
    handleQuickCollabTimelineEvent({ sessionId: 'deck_cd_brain', type: 'session.state', payload: { state: 'idle' } } as any, deps);
    await new Promise((r) => setTimeout(r, 15));

    expect(mirrorCalls).toEqual([
      { messageId: 'qcm_par_1', replyText: 'combined answer' },
      { messageId: 'qcm_par_2', replyText: 'combined answer' },
    ]);
    expect(getPendingQuickCollabMirrorCount('deck_cd_brain')).toBe(0);

    // Unrelated human turn clears stale active mirrors while preserving queued waiting mirrors
    mirrorCalls.length = 0;
    expect(await deliverQuickCollabPayload(makeMsg('qcm_act', 'active'), deps)).toBe('delivered');
    expect(await deliverQuickCollabPayload(makeMsg('qcm_wait', 'waiting'), deps)).toBe('delivered');
    handleQuickCollabTimelineEvent({ sessionId: 'deck_cd_brain', type: 'user.message', payload: { clientMessageId: quickCollabDispatchMessageId('qcm_act') } } as any, deps);
    handleQuickCollabTimelineEvent({ sessionId: 'deck_cd_brain', type: 'user.message', payload: { clientMessageId: 'human-unrelated' } } as any, deps);
    expect(getPendingQuickCollabMirrorCount('deck_cd_brain')).toBe(1);
    handleQuickCollabTimelineEvent({ sessionId: 'deck_cd_brain', type: 'assistant.text', payload: { text: 'human reply', streaming: false } } as any, deps);
    handleQuickCollabTimelineEvent({ sessionId: 'deck_cd_brain', type: 'session.state', payload: { state: 'idle' } } as any, deps);
    await new Promise((r) => setTimeout(r, 15));
    expect(mirrorCalls).toHaveLength(0);
    expect(getPendingQuickCollabMirrorCount('deck_cd_brain')).toBe(1);

    // Self-host wakeups (fanin: and host-relay:) dispatch into host without registering any mirror (zero loop)
    for (const batchId of ['fanin:qcb_1', 'host-relay:qcm_peer_1']) {
      expect(await deliverQuickCollabPayload(makeMsg(`qcm_self_${batchId}`, 'summary', {
        originServerId: 'srv-1',
        originSessionKey: 'deck_host_brain',
        targetServerId: 'srv-1',
        targetSessionKey: 'deck_host_brain',
        batchId,
        isWakeup: true,
      }), deps)).toBe('delivered');
    }
    expect(getPendingQuickCollabMirrorCount('deck_host_brain')).toBe(0);
  });

  it('prunes activeMirrorsBySession within QUICK_COLLAB_LIMITS.MAX_PENDING_MIRRORS', () => {
    const cap = QUICK_COLLAB_LIMITS.MAX_PENDING_MIRRORS;
    for (let i = 0; i < cap + 5; i += 1) {
      const messageId = `qcm_cap_${i}`;
      const dispatchId = quickCollabDispatchMessageId(messageId);
      registerWaitingQuickCollabMirror(
        'deck_cd_brain',
        dispatchId,
        {
          correlationId: `qcc_${i}`,
          messageId,
          originServerId: 'srv-host',
          originSessionKey: 'deck_host_brain',
          targetServerId: 'srv-1',
          targetSessionKey: 'deck_cd_brain',
          targetAlias: 'cd',
          hopCount: 1,
          expiresAt: 100_000,
        },
        1_000 + i,
      );
      activateQuickCollabMirrorTurn('deck_cd_brain', dispatchId, 1_000 + i);
    }
    expect(getPendingQuickCollabMirrorCount('deck_cd_brain')).toBe(cap);
    expect(getPendingQuickCollabMirrorCount()).toBe(cap);
  });

  it('settles back-to-back SDK turns A->B without idle bleed and keeps mixed [QC1, QC2, Normal] batch intact', async () => {
    const mirrorCalls: Array<{ messageId: string; replyText: string }> = [];
    const target = makeSession('deck_sdk_qc');
    const deps = {
      getSession: (name: string) => (name === target.name ? target : null),
      dispatchMessage: vi.fn().mockResolvedValue('sent'),
      loadCredential: async () => ({ serverId: 'srv-1', serverUrl: 'https://im.example', token: 'tok' }),
      fetchImpl: vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/mirror-reply') && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { messageId: string; replyText: string };
          mirrorCalls.push({ messageId: parsed.messageId, replyText: parsed.replyText });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      now: () => 20_000,
    };

    const makeMsg = (messageId: string) => ({
      messageId,
      correlationId: `qcc_${messageId}`,
      originServerId: 'srv-host',
      originServerName: 'host',
      originSessionKey: 'deck_host_brain',
      originAlias: 'host',
      targetServerId: 'srv-1',
      targetSessionKey: 'deck_sdk_qc',
      targetKind: 'main' as const,
      targetAlias: 'sdk',
      body: messageId,
      hopCount: 1 as const,
      expiresAt: 200_000,
      createdAt: 20_000,
    });

    // 1. Back-to-back turns A -> reply A -> B -> reply B -> idle (zero idle between A and B)
    expect(await deliverQuickCollabPayload(makeMsg('qcm_a'), deps)).toBe('delivered');
    expect(await deliverQuickCollabPayload(makeMsg('qcm_b'), deps)).toBe('delivered');
    const idA = quickCollabDispatchMessageId('qcm_a');
    const idB = quickCollabDispatchMessageId('qcm_b');

    bindQuickCollabMirrorBatch('deck_sdk_qc', [idA], { replaceActive: true }, 20_000);
    // Simulate user.message emitted by onDrain (must NOT clear active)
    handleQuickCollabTimelineEvent({ sessionId: 'deck_sdk_qc', type: 'user.message', payload: { clientMessageId: idA } } as any, deps);
    settleQuickCollabMirrorBatch('deck_sdk_qc', [idA], 'reply A', deps);
    // Turn B starts immediately via _drainPending with NO idle in between
    bindQuickCollabMirrorBatch('deck_sdk_qc', [idB], { replaceActive: true }, 20_001);
    handleQuickCollabTimelineEvent({ sessionId: 'deck_sdk_qc', type: 'user.message', payload: { clientMessageId: idB } } as any, deps);
    settleQuickCollabMirrorBatch('deck_sdk_qc', [idB], 'reply B', deps);
    // Trailing idle after B must NOT double-send or overwrite A
    handleQuickCollabTimelineEvent({ sessionId: 'deck_sdk_qc', type: 'session.state', payload: { state: 'idle' } } as any, deps);
    await new Promise((r) => setTimeout(r, 15));

    expect(mirrorCalls).toEqual([
      { messageId: 'qcm_a', replyText: 'reply A' },
      { messageId: 'qcm_b', replyText: 'reply B' },
    ]);

    // 2. Mixed onDrain batch [QC1, QC2, Normal] -> trailing Normal user.message MUST NOT clear QC1/QC2!
    mirrorCalls.length = 0;
    expect(await deliverQuickCollabPayload(makeMsg('qcm_m1'), deps)).toBe('delivered');
    expect(await deliverQuickCollabPayload(makeMsg('qcm_m2'), deps)).toBe('delivered');
    const idM1 = quickCollabDispatchMessageId('qcm_m1');
    const idM2 = quickCollabDispatchMessageId('qcm_m2');

    bindQuickCollabMirrorBatch('deck_sdk_qc', [idM1, idM2, 'human-msg-1'], { replaceActive: true }, 20_100);
    handleQuickCollabTimelineEvent({ sessionId: 'deck_sdk_qc', type: 'user.message', payload: { clientMessageId: idM1 } } as any, deps);
    handleQuickCollabTimelineEvent({ sessionId: 'deck_sdk_qc', type: 'user.message', payload: { clientMessageId: idM2 } } as any, deps);
    handleQuickCollabTimelineEvent({ sessionId: 'deck_sdk_qc', type: 'user.message', payload: { clientMessageId: 'human-msg-1' } } as any, deps);
    expect(getPendingQuickCollabMirrorCount('deck_sdk_qc')).toBe(2);

    settleQuickCollabMirrorBatch('deck_sdk_qc', [idM1, idM2, 'human-msg-1'], 'mixed batch reply', deps);
    await new Promise((r) => setTimeout(r, 15));
    expect(mirrorCalls).toEqual([
      { messageId: 'qcm_m1', replyText: 'mixed batch reply' },
      { messageId: 'qcm_m2', replyText: 'mixed batch reply' },
    ]);
    expect(getPendingQuickCollabMirrorCount('deck_sdk_qc')).toBe(0);

    // 3. Normal-only turn clears stale active mirror while preserving queued waiting mirror
    mirrorCalls.length = 0;
    expect(await deliverQuickCollabPayload(makeMsg('qcm_stale'), deps)).toBe('delivered');
    expect(await deliverQuickCollabPayload(makeMsg('qcm_queued'), deps)).toBe('delivered');
    bindQuickCollabMirrorBatch('deck_sdk_qc', [quickCollabDispatchMessageId('qcm_stale')], { replaceActive: true }, 20_200);
    bindQuickCollabMirrorBatch('deck_sdk_qc', ['unrelated-human'], { replaceActive: true }, 20_201);
    expect(getPendingQuickCollabMirrorCount('deck_sdk_qc')).toBe(1);
    settleQuickCollabMirrorBatch('deck_sdk_qc', ['unrelated-human'], 'unrelated reply', deps);
    await new Promise((r) => setTimeout(r, 15));
    expect(mirrorCalls).toHaveLength(0);
    expect(getPendingQuickCollabMirrorCount('deck_sdk_qc')).toBe(1);
  });

  it('drives real TransportSessionRuntime._drainPending and provider.onComplete for back-to-back A->B and mixed batches', async () => {
    const sessionKey = 'deck_sub_real_sdk_qc';
    const mirrorCalls: Array<{ messageId: string; replyText: string }> = [];
    let onCompleteCb: ((sid: string, msg: any) => void) | null = null;
    const providerSessionId = 'prov-qc-drain-1';

    const provider = {
      id: 'test-qc-drain-provider',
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
      createSession: vi.fn().mockResolvedValue(providerSessionId),
      endSession: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(undefined),
      respondApproval: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockResolvedValue(undefined),
      onDelta: () => () => undefined,
      onComplete: (cb: (sid: string, msg: any) => void) => {
        onCompleteCb = cb;
        return () => { onCompleteCb = null; };
      },
      onError: () => () => undefined,
      onApprovalRequest: () => undefined,
      onStatus: () => () => undefined,
      onUsage: () => () => undefined,
      onToolCall: () => () => undefined,
    } as unknown as TransportProvider;

    const hookDeps = {
      loadCredential: async () => ({ serverId: 'srv-1', serverUrl: 'https://im.example', token: 'tok' }),
      fetchImpl: vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/mirror-reply') && init?.body) {
          const parsed = JSON.parse(String(init.body)) as { messageId: string; replyText: string };
          mirrorCalls.push({ messageId: parsed.messageId, replyText: parsed.replyText });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      now: () => 30_000,
    };
    setQuickCollabMirrorHookDepsForTests(hookDeps);

    const rt = new TransportSessionRuntime(provider, sessionKey);
    try {
      await rt.initialize({ sessionName: sessionKey, agentType: 'claude-code-sdk' } as any);
      // Forward runtime.onDrain user.message events into handleQuickCollabTimelineEvent (matches lifecycle.ts!)
      rt.onDrain = (messages) => {
        for (const entry of messages) {
          handleQuickCollabTimelineEvent({
            sessionId: sessionKey,
            type: 'user.message',
            payload: { text: entry.text, clientMessageId: entry.clientMessageId },
          } as any, hookDeps);
        }
      };

      const makeMirror = (messageId: string) => ({
        correlationId: `qcc_${messageId}`,
        messageId,
        originServerId: 'srv-host',
        originSessionKey: 'deck_host_brain',
        targetServerId: 'srv-1',
        targetSessionKey: sessionKey,
        targetAlias: 'sdk',
        hopCount: 1 as const,
        expiresAt: 300_000,
      });

      // 1) Back-to-back A -> reply A -> B (queued while A runs) -> reply B (NO idle emitted between A and B)
      const idA = quickCollabDispatchMessageId('qcm_rt_a');
      const idB = quickCollabDispatchMessageId('qcm_rt_b');
      registerWaitingQuickCollabMirror(sessionKey, idA, makeMirror('qcm_rt_a'), 30_000);
      registerWaitingQuickCollabMirror(sessionKey, idB, makeMirror('qcm_rt_b'), 30_001);

      expect(rt.send('msg A', idA)).toBe('sent');
      // Queue B directly into _pendingMessages so onComplete(A) triggers _drainPending() -> B without idle!
      (rt as any)._pendingMessages.push({ clientMessageId: idB, text: 'msg B' });
      expect(onCompleteCb).not.toBeNull();
      onCompleteCb!(providerSessionId, { id: 'asst-a', role: 'assistant', content: 'answer for A', timestamp: 30_010 });
      await Promise.resolve();
      onCompleteCb!(providerSessionId, { id: 'asst-b', role: 'assistant', content: 'answer for B', timestamp: 30_020 });
      await new Promise((r) => setTimeout(r, 20));

      expect(mirrorCalls).toEqual([
        { messageId: 'qcm_rt_a', replyText: 'answer for A' },
        { messageId: 'qcm_rt_b', replyText: 'answer for B' },
      ]);

      // 2) Mixed _drainPending batch [QC1, QC2, Normal] -> trailing Normal user.message MUST NOT clear QC1/QC2
      mirrorCalls.length = 0;
      const idM1 = quickCollabDispatchMessageId('qcm_rt_m1');
      const idM2 = quickCollabDispatchMessageId('qcm_rt_m2');
      registerWaitingQuickCollabMirror(sessionKey, idM1, makeMirror('qcm_rt_m1'), 30_030);
      registerWaitingQuickCollabMirror(sessionKey, idM2, makeMirror('qcm_rt_m2'), 30_031);
      (rt as any)._pendingMessages.push(
        { clientMessageId: idM1, text: 'qc1' },
        { clientMessageId: idM2, text: 'qc2' },
        { clientMessageId: 'human-tail-1', text: 'normal tail' },
      );
      expect((rt as any)._drainPending()).toBe(true);
      expect(getPendingQuickCollabMirrorCount(sessionKey)).toBe(2);
      onCompleteCb!(providerSessionId, { id: 'asst-mix', role: 'assistant', content: 'answer for mixed', timestamp: 30_040 });
      await new Promise((r) => setTimeout(r, 20));

      expect(mirrorCalls).toEqual([
        { messageId: 'qcm_rt_m1', replyText: 'answer for mixed' },
        { messageId: 'qcm_rt_m2', replyText: 'answer for mixed' },
      ]);
      expect(getPendingQuickCollabMirrorCount(sessionKey)).toBe(0);

      // 3) final:true assistant.text followed by empty onComplete MUST still mirror the finalized reply
      //    while ignoring streaming/automation/memoryExcluded assistant.text events.
      mirrorCalls.length = 0;
      const idEmpty = quickCollabDispatchMessageId('qcm_rt_empty_comp');
      registerWaitingQuickCollabMirror(sessionKey, idEmpty, makeMirror('qcm_rt_empty_comp'), 30_050);
      expect(rt.send('msg empty completion', idEmpty)).toBe('sent');
      handleQuickCollabTimelineEvent({
        sessionId: sessionKey,
        type: 'assistant.text',
        payload: { text: 'streaming partial', streaming: true },
      } as any, hookDeps);
      handleQuickCollabTimelineEvent({
        sessionId: sessionKey,
        type: 'assistant.text',
        payload: { text: 'already finalized', streaming: false },
      } as any, hookDeps);
      handleQuickCollabTimelineEvent({
        sessionId: sessionKey,
        type: 'assistant.text',
        payload: { text: 'automation noise', streaming: false, automation: true },
      } as any, hookDeps);
      onCompleteCb!(providerSessionId, { id: 'asst-empty', role: 'assistant', content: '', timestamp: 30_060 });
      await new Promise((r) => setTimeout(r, 20));
      expect(mirrorCalls).toEqual([
        { messageId: 'qcm_rt_empty_comp', replyText: 'already finalized' },
      ]);
      expect(getPendingQuickCollabMirrorCount(sessionKey)).toBe(0);
    } finally {
      await rt.kill().catch(() => {});
    }
  });

  it('retries settled /mirror-reply on 5xx and network error with same messageId, and stops on 409/410/expiry/exhaustion', async () => {
    const target = makeSession('deck_sub_retry');
    const makeMsg = (messageId: string, expiresAt = 200_000) => ({
      messageId,
      correlationId: `qcc_${messageId}`,
      originServerId: 'srv-host',
      originServerName: 'host',
      originSessionKey: 'deck_host_brain',
      originAlias: 'host',
      targetServerId: 'srv-1',
      targetSessionKey: target.name,
      targetKind: 'sub' as const,
      targetAlias: 'retry',
      body: 'hi',
      hopCount: 1 as const,
      expiresAt,
      createdAt: 10_000,
    });

    // 1) First attempt returns 500 (e.g. server tx rollback), second throws network error, third returns 200
    const seenAttempts: Array<{ messageId: string; replyText: string }> = [];
    let callIdx = 0;
    const deps500 = {
      getSession: (name: string) => (name === target.name ? target : null),
      dispatchMessage: vi.fn().mockResolvedValue('sent'),
      loadCredential: async () => ({ serverId: 'srv-1', serverUrl: 'https://im.example', token: 'tok' }),
      mirrorRetryDelaysMs: [5, 5, 5],
      fetchImpl: vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/mirror-reply') && init?.body) {
          seenAttempts.push(JSON.parse(String(init.body)) as { messageId: string; replyText: string });
          callIdx += 1;
          if (callIdx === 1) return new Response(JSON.stringify({ error: 'db_error' }), { status: 500 });
          if (callIdx === 2) throw new Error('ECONNRESET');
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      now: () => 10_000,
    };

    expect(await deliverQuickCollabPayload(makeMsg('qcm_retry_ok'), deps500)).toBe('delivered');
    handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'user.message', payload: { clientMessageId: quickCollabDispatchMessageId('qcm_retry_ok') } } as any, deps500);
    handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'assistant.text', payload: { text: 'auto retried reply', streaming: false } } as any, deps500);
    handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'session.state', payload: { state: 'idle' } } as any, deps500);
    await new Promise((r) => setTimeout(r, 80));

    expect(callIdx).toBe(3);
    expect(seenAttempts).toHaveLength(3);
    expect(seenAttempts.every((a) => a.messageId === 'qcm_retry_ok' && a.replyText === 'auto retried reply')).toBe(true);
    expect(getPendingMirrorReplyRetryCount()).toBe(0);

    // 2) Terminal 409 (already mirrored duplicate) & 410 (expired) stop immediately with 0 retries
    for (const status of [409, 410, 404]) {
      let attempts = 0;
      const depsTerm = {
        ...deps500,
        fetchImpl: vi.fn(async (url: string) => {
          if (String(url).endsWith('/mirror-reply')) {
            attempts += 1;
            return new Response(JSON.stringify({ error: 'terminal' }), { status });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      };
      const mid = `qcm_term_${status}`;
      expect(await deliverQuickCollabPayload(makeMsg(mid), depsTerm)).toBe('delivered');
      handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'user.message', payload: { clientMessageId: quickCollabDispatchMessageId(mid) } } as any, depsTerm);
      handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'assistant.text', payload: { text: 'done', streaming: false } } as any, depsTerm);
      handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'session.state', payload: { state: 'idle' } } as any, depsTerm);
      await new Promise((r) => setTimeout(r, 30));
      expect(attempts).toBe(1);
      expect(getPendingMirrorReplyRetryCount()).toBe(0);
    }

    // 3) Retry stops cleanly once bounded delays are exhausted
    let exhaustAttempts = 0;
    const depsExhaust = {
      ...deps500,
      mirrorRetryDelaysMs: [5, 5],
      fetchImpl: vi.fn(async (url: string) => {
        if (String(url).endsWith('/mirror-reply')) {
          exhaustAttempts += 1;
          return new Response(JSON.stringify({ error: 'still_down' }), { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    };
    expect(await deliverQuickCollabPayload(makeMsg('qcm_exhaust'), depsExhaust)).toBe('delivered');
    handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'user.message', payload: { clientMessageId: quickCollabDispatchMessageId('qcm_exhaust') } } as any, depsExhaust);
    handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'assistant.text', payload: { text: 'reply', streaming: false } } as any, depsExhaust);
    handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'session.state', payload: { state: 'idle' } } as any, depsExhaust);
    await new Promise((r) => setTimeout(r, 80));
    expect(exhaustAttempts).toBe(3); // initial + 2 retries
    expect(getPendingMirrorReplyRetryCount()).toBe(0);

    // 4) Retry stops cleanly when message expires before next backoff delay
    let expiryAttempts = 0;
    const depsExpiry = {
      ...deps500,
      mirrorRetryDelaysMs: [500],
      now: () => 199_900,
      fetchImpl: vi.fn(async (url: string) => {
        if (String(url).endsWith('/mirror-reply')) {
          expiryAttempts += 1;
          return new Response(JSON.stringify({ error: 'transient' }), { status: 500 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    };
    expect(await deliverQuickCollabPayload(makeMsg('qcm_exp', 200_000), depsExpiry)).toBe('delivered');
    handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'user.message', payload: { clientMessageId: quickCollabDispatchMessageId('qcm_exp') } } as any, depsExpiry);
    handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'assistant.text', payload: { text: 'reply', streaming: false } } as any, depsExpiry);
    handleQuickCollabTimelineEvent({ sessionId: target.name, type: 'session.state', payload: { state: 'idle' } } as any, depsExpiry);
    await new Promise((r) => setTimeout(r, 20));
    expect(expiryAttempts).toBe(1);
    expect(getPendingMirrorReplyRetryCount()).toBe(0);
  });
});
