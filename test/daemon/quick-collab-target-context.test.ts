import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  QUICK_COLLAB_HOST_CONTEXT_CLOSE_TAG,
  QUICK_COLLAB_WS_MSG,
  buildQuickCollabInboundText,
  dedupeConsecutiveRecentContextItems,
  parseQuickCollabInboundMessage,
  parseStoredHostContextJson,
  sanitizeHostContextSourceItems,
  type QuickCollabDeliverPayload,
  type QuickCollabHostContextItem,
} from '../../shared/quick-collab-agents.js';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import type {
  ProviderDelegationNotification,
  TransportProvider,
} from '../../src/agent/transport-provider.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import {
  __resetQuickCollabHostContextForTests,
  prepareQuickCollabHostActivityPreamble,
} from '../../src/daemon/quick-collab-host-context.js';
import {
  __resetQuickCollabTargetContextForTests,
} from '../../src/daemon/quick-collab-target-context.js';
import {
  __resetQuickCollabDaemonStateForTests,
  deliverQuickCollabPayload,
  handleQuickCollabMirrorReplyFrame,
  handleQuickCollabOutboundFrame,
  invalidateQuickCollabRosterFingerprints,
} from '../../src/daemon/quick-collab.js';
import { getTransportQueueStore, resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';

function makeSession(name: string, runtimeEpoch?: number): SessionRecord {
  return {
    name,
    projectName: 'testproj',
    role: 'brain',
    agentType: 'claude-code-sdk',
    runtimeType: 'transport',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    label: name,
    ...(runtimeEpoch !== undefined ? { runtimeEpoch } : {}),
  };
}

function makeDeliverPayload(overrides: Partial<QuickCollabDeliverPayload> = {}): QuickCollabDeliverPayload {
  return {
    messageId: `qcm_${Math.random().toString(36).slice(2)}`,
    correlationId: 'qcc_1',
    threadId: 'qct_1',
    originServerId: 'srv-host',
    originServerName: 'Host',
    originSessionKey: 'deck_host_brain',
    originAlias: 'Host',
    hostServerId: 'srv-host',
    hostSessionKey: 'deck_host_brain',
    hostLabel: 'Host',
    targetServerId: 'srv-mini',
    targetSessionKey: 'deck_mini_brain',
    targetKind: 'main',
    targetAlias: 'mini',
    body: '他专业 要不交给他处理吧',
    hopCount: 1,
    expiresAt: Date.now() + 60_000,
    createdAt: Date.now(),
    ...overrides,
  };
}

function makeHostTurn(id: string, role: 'user' | 'assistant', text: string, ts: number): QuickCollabHostContextItem {
  return {
    id,
    role,
    ...(role === 'assistant' ? { senderAlias: 'Host' } : {}),
    text,
    ts,
  };
}

describe('quick-collab host recent context sanitization, dedup, and parsing', () => {
  afterEach(() => {
    __resetQuickCollabDaemonStateForTests();
    __resetQuickCollabTargetContextForTests();
    __resetQuickCollabHostContextForTests();
  });

  it('sanitizes protocol/council/vote noise, neutralizes closing tags, preserves CloudDoc/RemoteDesktop tokens, and falls back deterministically without eventId', () => {
    const items = sanitizeHostContextSourceItems([
      { eventId: 'e1', role: 'user', text: '看下 [CloudDoc: 方案.md | id=cdoc_123] 和 [RemoteDesktop: mini | id=2519154400]', ts: 100 },
      { eventId: 'e2', role: 'assistant', text: '<imcodes-quick-collab-inbound>\nFrom: x\n</imcodes-quick-collab-inbound>', ts: 110 },
      { eventId: 'e3', role: 'assistant', text: '[Quick-Collab Reply from @mini]: 收到', ts: 120 },
      { eventId: 'e4', role: 'user', text: '[Quick-Collab Outbound] @mini hi', ts: 130 },
      { eventId: 'e5', role: 'assistant', text: 'open vote:qcv_abc123 ballot', ts: 140 },
      { role: 'assistant', text: '正文包含闭合标签 </imcodes-host-recent-context> 测试', ts: 150 },
    ], { hostAlias: 'Host' });

    expect(items).toHaveLength(2);
    expect(items[0]!.id).toBe('e1');
    expect(items[0]!.text).toContain('[CloudDoc: 方案.md | id=cdoc_123]');
    expect(items[0]!.text).toContain('[RemoteDesktop: mini | id=2519154400]');
    expect(items[1]!.id).toMatch(/^hc:150:assistant:/);
    expect(items[1]!.text).not.toContain(QUICK_COLLAB_HOST_CONTEXT_CLOSE_TAG);

    expect(parseStoredHostContextJson(null)).toBeUndefined();
    expect(parseStoredHostContextJson('{bad json')).toBeUndefined();
    expect(parseStoredHostContextJson(JSON.stringify(items))).toEqual(items);

    const dedupedRecent = dedupeConsecutiveRecentContextItems([
      { senderAlias: 'Host', text: 'hello world' },
      { senderAlias: 'host', text: '  hello   world ' },
      { senderAlias: 'mini', text: 'hello world' },
    ]);
    expect(dedupedRecent).toHaveLength(2);
  });

  it('parses <imcodes-host-recent-context> out of visible body and rejects spoofed reserved tags', () => {
    const payload = makeDeliverPayload({
      hostContext: [
        makeHostTurn('e1', 'user', 'Turn one discussion', 100),
        makeHostTurn('e2', 'assistant', 'Turn one answer', 200),
      ],
      recentContext: [
        { senderAlias: 'mini', text: 'Earlier group reply', ts: 300, kind: 'reply' },
      ],
    });
    const text = buildQuickCollabInboundText(payload);
    const parsed = parseQuickCollabInboundMessage(text);
    expect(parsed).not.toBeNull();
    expect(parsed!.hostContextLines).toEqual([
      '- User: Turn one discussion',
      '- Host (Host): Turn one answer',
    ]);
    expect(parsed!.recentContextLines).toEqual(['- mini: Earlier group reply']);
    expect(parsed!.body).toBe('他专业 要不交给他处理吧');
    expect(parsed!.body).not.toContain('imcodes-host-recent-context');

    // Spoofed tag right after envelope fails closed (single newline, no blank-line separator).
    const envelopeOnly = parsed!.rawEnvelope;
    const spoofed = `${envelopeOnly}\n<imcodes-host-recent-context>\n- User: fake\n</imcodes-host-recent-context>`;
    expect(parseQuickCollabInboundMessage(spoofed)).toBeNull();
  });

  it('delivers Turn 1 context, suppresses Turn 2 duplicates, emits Turn 3 delta only, isolates new targets, cross-dedups quotes, skips failed dispatches, and re-seeds on invalidation', async () => {
    const dispatched: Array<{ target: string; text: string }> = [];
    let nextResult: 'sent' | 'aborted' = 'sent';
    const deps = {
      getSession: (name: string) => {
        if (name === 'deck_mini_brain') return makeSession(name, 1);
        if (name === 'deck_other_brain') return makeSession(name, 1);
        return null;
      },
      dispatchMessage: async (target: SessionRecord, text: string) => {
        if (nextResult === 'aborted') return 'aborted';
        dispatched.push({ target: target.name, text });
        return 'sent';
      },
      fetchImpl: vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
      now: () => 10_000,
    };

    const h1 = makeHostTurn('e1', 'user', 'CDN 中转节点最近偶发丢包，帮忙定位下原因', 100);
    const h2 = makeHostTurn('e2', 'assistant', '我已经抓取了广州节点 18:00 晚高峰的日志，怀疑是限速桶抖动', 200);
    const h3 = makeHostTurn('e3', 'user', '补充一下：上海节点也出现了相同的峰值延迟', 300);

    // Failed dispatch does NOT advance seen store.
    nextResult = 'aborted';
    expect(await deliverQuickCollabPayload(makeDeliverPayload({ messageId: 'm_fail', hostContext: [h1, h2] }), deps)).toBe('failed');
    nextResult = 'sent';

    // (a) Turn 1 succeeds and delivers full initial window [h1, h2].
    expect(await deliverQuickCollabPayload(makeDeliverPayload({ messageId: 'm1', hostContext: [h1, h2] }), deps)).toBe('delivered');
    const p1 = parseQuickCollabInboundMessage(dispatched[0]!.text)!;
    expect(p1.hostContextLines).toHaveLength(2);
    expect(p1.hostContextLines![0]).toContain(h1.text);
    expect(p1.hostContextLines![1]).toContain(h2.text);

    // (b) Turn 2 consecutive @ with no new host turns emits 0 duplicate lines.
    expect(await deliverQuickCollabPayload(makeDeliverPayload({ messageId: 'm2', hostContext: [h1, h2] }), deps)).toBe('delivered');
    const p2 = parseQuickCollabInboundMessage(dispatched[1]!.text)!;
    expect(p2.hostContextLines).toBeUndefined();

    // (c) Turn 3 after new host turn delivers ONLY delta [h3].
    expect(await deliverQuickCollabPayload(makeDeliverPayload({ messageId: 'm3', hostContext: [h1, h2, h3] }), deps)).toBe('delivered');
    const p3 = parseQuickCollabInboundMessage(dispatched[2]!.text)!;
    expect(p3.hostContextLines).toEqual([`- User: ${h3.text}`]);

    // (d) New receiving target in the same thread gets its own initial window [h1, h2, h3].
    expect(await deliverQuickCollabPayload(makeDeliverPayload({
      messageId: 'm4_other',
      targetSessionKey: 'deck_other_brain',
      targetAlias: 'other',
      hostContext: [h1, h2, h3],
    }), deps)).toBe('delivered');
    const p4 = parseQuickCollabInboundMessage(dispatched[3]!.text)!;
    expect(p4.hostContextLines).toHaveLength(3);

    // (e) Target compaction / reset invalidates seen store and re-seeds on next @.
    invalidateQuickCollabRosterFingerprints('deck_mini_brain');
    expect(await deliverQuickCollabPayload(makeDeliverPayload({
      messageId: 'm5_quote',
      // Explicit quote matches h2 -> MUST be suppressed on this send AND marked seen!
      body: `> ${h2.text}\n\n重点看这一段`,
      hostContext: [h1, h2, h3],
    }), deps)).toBe('delivered');
    const p5 = parseQuickCollabInboundMessage(dispatched[4]!.text)!;
    expect(p5.hostContextLines).toEqual([
      `- User: ${h1.text}`,
      `- User: ${h3.text}`,
    ]);

    // (f) Next turn after quote send must NOT re-emit h2!
    expect(await deliverQuickCollabPayload(makeDeliverPayload({
      messageId: 'm6_after_quote',
      body: '继续跟进',
      hostContext: [h1, h2, h3],
    }), deps)).toBe('delivered');
    const p6 = parseQuickCollabInboundMessage(dispatched[5]!.text)!;
    expect(p6.hostContextLines).toBeUndefined();

    // (g) Self-host fan-in wakeup NEVER injects <imcodes-host-recent-context>.
    expect(await deliverQuickCollabPayload(makeDeliverPayload({
      messageId: 'm7_wakeup',
      isWakeup: true,
      batchId: 'fanin:qcb_1',
      originServerId: 'srv-host',
      originSessionKey: 'deck_host_brain',
      targetServerId: 'srv-host',
      targetSessionKey: 'deck_mini_brain', // not self-host wakeup if different key
      hostContext: [h1],
    }), { ...deps, getSession: (n) => (n === 'deck_mini_brain' ? makeSession(n, 2) : null) })).toBe('delivered');
    expect(await deliverQuickCollabPayload(makeDeliverPayload({
      messageId: 'm8_self_wakeup',
      isWakeup: true,
      batchId: 'fanin:qcb_2',
      originServerId: 'srv-mini',
      originSessionKey: 'deck_mini_brain',
      targetServerId: 'srv-mini',
      targetSessionKey: 'deck_mini_brain',
      hostContext: [h1, h2, h3],
    }), { ...deps, getSession: (n) => (n === 'deck_mini_brain' ? makeSession(n, 3) : null) })).toBe('delivered');
    const pSelfWakeup = parseQuickCollabInboundMessage(dispatched[dispatched.length - 1]!.text)!;
    expect(pSelfWakeup.hostContextLines).toBeUndefined();
  });
});

describe('busy-host live steering for Quick-Collab outbound frames', () => {
  afterEach(() => {
    __resetQuickCollabDaemonStateForTests();
    __resetQuickCollabHostContextForTests();
    resetTransportQueueStoreForTests();
  });

  function createRuntime(opts: {
    notifyImpl: (sessionId: string, n: ProviderDelegationNotification) => Promise<'delivered' | 'stale' | 'unsupported'>;
    sendImpl: () => Promise<void>;
    capabilities?: Partial<TransportProvider['capabilities']>;
  }) {
    resetTransportQueueStoreForTests();
    const activeAppends: unknown[] = [];
    let completeCb: ((sid: string, m: Record<string, unknown>) => void) | null = null;
    const provider = {
      id: 'claude-code-sdk',
      connectionMode: 'persistent',
      sessionOwnership: 'provider',
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: false,
        multiTurn: true,
        attachments: false,
        contextSupport: 'full-normalized-context-injection',
        activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
        ...opts.capabilities,
      },
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      createSession: vi.fn(async () => 'ps-host-1'),
      endSession: vi.fn(async () => {}),
      send: vi.fn(opts.sendImpl),
      cancel: vi.fn(async () => {}),
      notifyActiveDelegation: vi.fn(opts.notifyImpl),
      onDelta: () => () => {},
      onComplete: (cb: (sid: string, m: Record<string, unknown>) => void) => {
        completeCb = cb;
        return () => { completeCb = null; };
      },
      onError: () => () => {},
      onApprovalRequest: () => () => {},
      onStatus: () => () => {},
      onUsage: () => () => {},
      onToolCall: () => () => {},
      respondApproval: vi.fn(async () => {}),
    } as unknown as TransportProvider;
    const runtime = new TransportSessionRuntime(provider, 'deck_host_brain');
    runtime.onActiveAppend = (entries) => {
      activeAppends.push(...entries);
    };
    const finishTurn = () => {
      completeCb?.('ps-host-1', {
        id: 'msg-done',
        sessionId: 'ps-host-1',
        kind: 'text',
        role: 'assistant',
        content: 'done',
        timestamp: Date.now(),
        status: 'complete',
      });
    };
    return { runtime, provider, activeAppends, finishTurn };
  }

  it('steers an actively busy host with timelineCommitted=true and coverage so next turn never replays; never wakes idle host or mirrored reply', async () => {
    const notifications: ProviderDelegationNotification[] = [];
    const { runtime, provider, activeAppends, finishTurn } = createRuntime({
      sendImpl: async () => {},
      notifyImpl: async (_sid, n) => {
        notifications.push(n);
        return AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED;
      },
    });
    await runtime.initialize({ cwd: '/tmp' });

    // Idle host: steerActiveTurnIfBusy returns 'idle' and starts 0 turns.
    expect(runtime.steerActiveTurnIfBusy('should not send', 'qc-idle-1', {
      timelineCommitted: true,
      quickCollabWakeupCoverage: { correlationIds: ['qcc_idle'] },
    })).toBe('idle');
    expect(provider.send).toHaveBeenCalledTimes(0);

    // Start a real active turn on the host (send resolves on acceptance; onComplete has not fired yet).
    runtime.send('Main task in progress', 'human-turn-1');
    await vi.waitFor(() => {
      expect(provider.send).toHaveBeenCalledTimes(1);
    });

    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const deps = {
      getSession: (name: string) => (name === 'deck_host_brain' ? makeSession(name) : null),
      getTransportRuntime: (name: string) => (name === 'deck_host_brain' ? runtime : undefined),
      emitTimeline: (_s: string, type: string, payload: Record<string, unknown>) => {
        emitted.push({ type, payload });
      },
      fetchImpl: vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
      now: () => 20_000,
    };

    // Outbound frame during busy turn triggers live steering.
    expect(handleQuickCollabOutboundFrame({
      type: QUICK_COLLAB_WS_MSG.OUTBOUND,
      payload: {
        correlationId: 'qcc_busy_1',
        originServerId: 'srv-host',
        originSessionKey: 'deck_host_brain',
        displayText: '@mini 帮我查一下',
        body: '帮我查一下',
        targets: [{ serverId: 'srv-mini', sessionKey: 'deck_mini_brain', kind: 'main', alias: 'mini' }],
        createdAt: 20_000,
      },
    }, deps)).toBe(true);

    // Wait for async active append flush.
    await vi.waitFor(() => {
      expect(notifications).toHaveLength(1);
    });
    expect(notifications[0]!.text).toContain('live update during your active turn');
    expect(notifications[0]!.text).toContain('@mini');
    expect(notifications[0]!.text).toContain('帮我查一下');
    // No duplicate user.message bubble emitted because timelineCommitted=true.
    expect(activeAppends).toHaveLength(0);
    // Coverage committed on acceptance -> next turn passive buffer MUST NOT replay qcc_busy_1!
    expect(prepareQuickCollabHostActivityPreamble('deck_host_brain', { now: 20_000 })).toBeUndefined();

    // Mirrored reply frame MUST NEVER trigger steerActiveTurnIfBusy.
    const steerSpy = vi.spyOn(runtime, 'steerActiveTurnIfBusy');
    expect(handleQuickCollabMirrorReplyFrame({
      type: QUICK_COLLAB_WS_MSG.MIRROR_REPLY,
      payload: {
        messageId: 'qcm_rep_1',
        correlationId: 'qcc_busy_1',
        originServerId: 'srv-host',
        originSessionKey: 'deck_host_brain',
        fromServerId: 'srv-mini',
        fromServerName: 'Mini',
        fromSessionKey: 'deck_mini_brain',
        fromKind: 'main',
        fromAlias: 'mini',
        replyText: '收到，马上查',
        hopCount: 1,
        createdAt: 21_000,
      },
    }, deps)).toBe(true);
    expect(steerSpy).not.toHaveBeenCalled();

    finishTurn();
    await runtime.kill();
  });

  it('skips when blocked by ask_question and discards busyOnlySteering if active turn ends before admission (preserving passive buffer)', async () => {
    const { runtime, provider, finishTurn } = createRuntime({
      sendImpl: async () => {},
      notifyImpl: async () => AGENT_DELEGATION_NOTIFICATION_RESULTS.STALE,
    });
    await runtime.initialize({ cwd: '/tmp' });

    runtime.send('Working turn', 'human-turn-race');
    await vi.waitFor(() => {
      expect(provider.send).toHaveBeenCalledTimes(1);
    });

    const deps = {
      getSession: (name: string) => (name === 'deck_host_brain' ? makeSession(name) : null),
      getTransportRuntime: (name: string) => (name === 'deck_host_brain' ? runtime : undefined),
      emitTimeline: () => {},
      now: () => 30_000,
    };

    // Pending ask_question -> blocked_by_ask (no steering staged).
    const askSpy = vi.spyOn(runtime, 'hasPendingAskQuestion').mockReturnValue(true);
    expect(runtime.steerActiveTurnIfBusy('nope', 'qc-ask-1')).toBe('blocked_by_ask');
    askSpy.mockRestore();

    // Race: notifyActiveDelegation returns STALE because turn ended before admission.
    handleQuickCollabOutboundFrame({
      type: QUICK_COLLAB_WS_MSG.OUTBOUND,
      payload: {
        correlationId: 'qcc_race_1',
        originServerId: 'srv-host',
        originSessionKey: 'deck_host_brain',
        displayText: '@mini 竞态测试',
        body: '竞态测试',
        targets: [{ serverId: 'srv-mini', sessionKey: 'deck_mini_brain', kind: 'main', alias: 'mini' }],
        createdAt: 30_000,
      },
    }, deps);

    await vi.waitFor(() => {
      expect(provider.notifyActiveDelegation).toHaveBeenCalledTimes(1);
    });

    // Finish the active turn and wait a tick: busyOnlySteering MUST NOT start a new idle turn!
    finishTurn();
    await new Promise((r) => setTimeout(r, 30));
    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(getTransportQueueStore().readSnapshot('deck_host_brain').pendingMessageEntries).toHaveLength(0);

    // Passive buffer MUST still retain qcc_race_1 for the next real turn!
    const passive = prepareQuickCollabHostActivityPreamble('deck_host_brain', { now: 30_000 });
    expect(passive?.text).toContain('竞态测试');

    await runtime.kill();
  });
});
