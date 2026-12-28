import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  QUICK_COLLAB_TIMELINE_EVENTS,
  QUICK_COLLAB_WS_MSG,
} from '../../shared/quick-collab-agents.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import {
  QUICK_COLLAB_HOST_CONTEXT_LIMITS,
  __resetQuickCollabHostContextForTests,
  markQuickCollabHostActivitySeen,
  prepareQuickCollabHostActivityPreamble,
  recordQuickCollabHostOutbound,
  recordQuickCollabHostReply,
} from '../../src/daemon/quick-collab-host-context.js';
import {
  __resetQuickCollabDaemonStateForTests,
  deliverQuickCollabPayload,
  handleQuickCollabMirrorReplyFrame,
  handleQuickCollabOutboundFrame,
} from '../../src/daemon/quick-collab.js';

function makeSession(name: string): SessionRecord {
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
    label: 'Host Brain',
  };
}

describe('quick-collab host window activity context', () => {
  afterEach(() => {
    __resetQuickCollabDaemonStateForTests();
    __resetQuickCollabHostContextForTests();
  });

  it('records outbound @target frames (without memoryExcluded), injects into next turn, commits only snapshotted IDs, and preserves concurrent arrivals and failed sends', () => {
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const deps = {
      getSession: (name: string) => (name === 'deck_host_brain' ? makeSession(name) : null),
      emitTimeline: (_s: string, type: string, payload: Record<string, unknown>) => {
        emitted.push({ type, payload });
      },
      now: () => 10_000,
    };

    expect(handleQuickCollabOutboundFrame({
      type: QUICK_COLLAB_WS_MSG.OUTBOUND,
      payload: {
        correlationId: 'qcc_1',
        originServerId: 'srv-1',
        originSessionKey: 'deck_host_brain',
        displayText: '@mini 帮我看看 CI 为什么红了',
        body: '帮我看看 CI 为什么红了',
        targets: [{ serverId: 'srv-2', sessionKey: 'deck_mini_brain', kind: 'main', alias: 'mini' }],
        createdAt: 10_000,
      },
    }, deps)).toBe(true);

    // Outbound timeline card stays displayOnly for UI rendering, but is no longer memoryExcluded.
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.type).toBe(QUICK_COLLAB_TIMELINE_EVENTS.OUTBOUND);
    expect(emitted[0]!.payload.displayOnly).toBe(true);
    expect(emitted[0]!.payload.memoryExcluded).toBeUndefined();

    // Uncommitted (failed/aborted) prepare leaves activity unseen for retry.
    const abortedTurn = prepareQuickCollabHostActivityPreamble('deck_host_brain', { now: 10_100 });
    expect(abortedTurn).toBeTruthy();
    expect(abortedTurn!.text).toContain('<imcodes-quick-collab-window-activity');
    expect(abortedTurn!.text).toContain('[Sent to @mini]: 帮我看看 CI 为什么红了');
    expect(abortedTurn!.text).toContain('</imcodes-quick-collab-window-activity>');

    // Retry still sees the exact same outbound message.
    const retryTurn = prepareQuickCollabHostActivityPreamble('deck_host_brain', { now: 10_200 });
    expect(retryTurn).toBeTruthy();
    expect(retryTurn!.text).toContain('qcc_1' in retryTurn ? '' : '帮我看看 CI 为什么红了');

    // A newer @other message arrives while retryTurn is still in flight.
    handleQuickCollabOutboundFrame({
      type: QUICK_COLLAB_WS_MSG.OUTBOUND,
      payload: {
        correlationId: 'qcc_2',
        originServerId: 'srv-1',
        originSessionKey: 'deck_host_brain',
        displayText: '@server 查下 nginx 日志',
        body: '查下 nginx 日志',
        targets: [{ serverId: 'srv-3', sessionKey: 'deck_srv_brain', kind: 'main', alias: 'server' }],
        createdAt: 10_250,
      },
    }, deps);

    // Committing retryTurn removes ONLY qcc_1 and preserves concurrent qcc_2.
    retryTurn!.commit();
    retryTurn!.commit(); // idempotent

    const nextTurn = prepareQuickCollabHostActivityPreamble('deck_host_brain', { now: 10_300 });
    expect(nextTurn).toBeTruthy();
    expect(nextTurn!.text).not.toContain('帮我看看 CI 为什么红了');
    expect(nextTurn!.text).toContain('[Sent to @server]: 查下 nginx 日志');
    nextTurn!.commit();

    expect(prepareQuickCollabHostActivityPreamble('deck_host_brain', { now: 10_400 })).toBeUndefined();
  });

  it('records mirrored replies (without memoryExcluded) and clears matching correlationId on successful self-host fan-in wakeup without wiping on failed dispatch', async () => {
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const dispatchMessage = vi.fn(async () => 'aborted' as const);
    const deps = {
      getSession: (name: string) => (name === 'deck_host_brain' ? makeSession(name) : null),
      dispatchMessage,
      emitTimeline: (_s: string, type: string, payload: Record<string, unknown>) => {
        emitted.push({ type, payload });
      },
      loadCredential: async () => null,
      now: () => 20_000,
    };

    handleQuickCollabOutboundFrame({
      type: QUICK_COLLAB_WS_MSG.OUTBOUND,
      payload: {
        correlationId: 'qcc_batch',
        originServerId: 'srv-1',
        originSessionKey: 'deck_host_brain',
        displayText: '@mini check build',
        body: 'check build',
        targets: [{ serverId: 'srv-2', sessionKey: 'deck_mini_brain', kind: 'main', alias: 'mini' }],
        createdAt: 20_000,
      },
    }, deps);
    handleQuickCollabMirrorReplyFrame({
      type: QUICK_COLLAB_WS_MSG.MIRROR_REPLY,
      payload: {
        messageId: 'qcm_rep_1',
        correlationId: 'qcc_batch',
        originServerId: 'srv-1',
        originSessionKey: 'deck_host_brain',
        fromServerId: 'srv-2',
        fromServerName: 'mini-host',
        fromSessionKey: 'deck_mini_brain',
        fromKind: 'main',
        fromAlias: 'mini',
        replyText: 'Build failed on test X',
        hopCount: 1,
        createdAt: 20_500,
      },
    }, deps);

    expect(emitted[1]!.type).toBe(QUICK_COLLAB_TIMELINE_EVENTS.REPLY);
    expect(emitted[1]!.payload.memoryExcluded).toBeUndefined();

    // Also record an unrelated outbound from another correlationId that must NOT be cleared.
    recordQuickCollabHostOutbound('deck_host_brain', {
      id: 'qcc_other',
      targets: ['qa'],
      body: 'unrelated question',
      ts: 20_600,
    }, 20_600);

    // Failed self-host wakeup MUST leave batch activity unseen.
    const wakeupPayload = {
      messageId: 'qcm_fanin_1',
      correlationId: 'qcc_batch',
      threadId: 'qct_1',
      batchId: 'fanin:b1',
      isWakeup: true,
      originServerId: 'srv-1',
      originServerName: 'mini-host',
      originSessionKey: 'deck_host_brain',
      originAlias: 'mini',
      targetServerId: 'srv-1',
      targetSessionKey: 'deck_host_brain',
      targetKind: 'main' as const,
      targetAlias: 'Host Brain',
      body: 'Original message to @mini: check build\nReply from @mini: Build failed on test X',
      hopCount: 1 as const,
      expiresAt: 60_000,
      createdAt: 20_700,
    };
    expect(await deliverQuickCollabPayload(wakeupPayload, deps)).toBe('failed');
    const stillUnseen = prepareQuickCollabHostActivityPreamble('deck_host_brain', { now: 20_800 });
    expect(stillUnseen?.text).toContain('check build');
    expect(stillUnseen?.text).toContain('Build failed on test X');

    // Even when dispatchMessage returns 'sent'/'queued' without final model acceptance
    // (onProcessDelivered or SDK runtime acceptance), covered activity MUST remain unseen.
    const coveredWakeupPayload = {
      ...wakeupPayload,
      coveredReplyMessageIds: ['qcm_rep_1'],
      coveredOutboundCorrelationIds: ['qcc_batch'],
    };
    dispatchMessage.mockResolvedValueOnce('queued' as never);
    expect(await deliverQuickCollabPayload(coveredWakeupPayload, deps)).toBe('delivered');
    const stillUnseenWhileQueued = prepareQuickCollabHostActivityPreamble('deck_host_brain', { now: 20_850 });
    expect(stillUnseenWhileQueued?.text).toContain('check build');
    expect(stillUnseenWhileQueued?.text).toContain('Build failed on test X');

    // Once onProcessDelivered fires (actual delivery), exact covered IDs are marked seen while qcc_other stays.
    dispatchMessage.mockImplementationOnce(async (_target: unknown, _text: unknown, opts?: any) => {
      expect(opts?.quickCollabWakeupCoverage).toEqual({
        messageIds: ['qcm_rep_1'],
        correlationIds: ['qcc_batch'],
      });
      opts?.onProcessDelivered?.();
      return 'sent' as const;
    });
    expect(await deliverQuickCollabPayload({ ...coveredWakeupPayload, messageId: 'qcm_fanin_2' }, deps)).toBe('delivered');
    const afterWakeup = prepareQuickCollabHostActivityPreamble('deck_host_brain', { now: 20_900 });
    expect(afterWakeup).toBeTruthy();
    expect(afterWakeup!.text).not.toContain('check build');
    expect(afterWakeup!.text).not.toContain('Build failed on test X');
    expect(afterWakeup!.text).toContain('[Sent to @qa]: unrelated question');

    // Legacy fanin: wakeup without explicit coverage MUST leave unseen activity intact.
    dispatchMessage.mockImplementationOnce(async (_target: unknown, _text: unknown, opts?: any) => {
      expect(opts?.quickCollabWakeupCoverage).toBeUndefined();
      opts?.onProcessDelivered?.();
      return 'sent' as const;
    });
    expect(await deliverQuickCollabPayload({ ...wakeupPayload, messageId: 'qcm_fanin_legacy' }, deps)).toBe('delivered');
    expect(prepareQuickCollabHostActivityPreamble('deck_host_brain', { now: 20_950 })?.text).toContain('unrelated question');
  });

  it('prevents replay when wakeup arrives before mirror-reply or outbound frame', async () => {
    const dispatchMessage = vi.fn(async (_target: unknown, _text: unknown, opts?: any) => {
      opts?.onProcessDelivered?.();
      return 'sent' as const;
    });
    const deps = {
      getSession: (name: string) => (name === 'deck_order_brain' ? makeSession(name) : null),
      dispatchMessage,
      emitTimeline: () => {},
      loadCredential: async () => null,
      now: () => 30_000,
    };

    const wakeupPayload = {
      messageId: 'qcm_fanin_order',
      correlationId: 'qcc_wb',
      threadId: 'qct_wb',
      batchId: 'fanin:b_wb',
      isWakeup: true,
      originServerId: 'srv-1',
      originServerName: 'mini-host',
      originSessionKey: 'deck_order_brain',
      originAlias: 'mini',
      targetServerId: 'srv-1',
      targetSessionKey: 'deck_order_brain',
      targetKind: 'main' as const,
      targetAlias: 'Host Brain',
      body: 'Original message to @mini: early question\nReply from @mini: early answer',
      coveredReplyMessageIds: ['qcm_wb_r1'],
      coveredOutboundCorrelationIds: ['qcc_wb'],
      hopCount: 1 as const,
      expiresAt: 90_000,
      createdAt: 30_100,
    };

    expect(await deliverQuickCollabPayload(wakeupPayload, deps)).toBe('delivered');

    // Now the outbound frame and mirrored reply arrive late.
    handleQuickCollabOutboundFrame({
      type: QUICK_COLLAB_WS_MSG.OUTBOUND,
      payload: {
        correlationId: 'qcc_wb',
        originServerId: 'srv-1',
        originSessionKey: 'deck_order_brain',
        displayText: '@mini early question',
        body: 'early question',
        targets: [{ serverId: 'srv-2', sessionKey: 'deck_mini_brain', kind: 'main', alias: 'mini' }],
        createdAt: 30_000,
      },
    }, deps);
    handleQuickCollabMirrorReplyFrame({
      type: QUICK_COLLAB_WS_MSG.MIRROR_REPLY,
      payload: {
        messageId: 'qcm_wb_r1',
        correlationId: 'qcc_wb',
        originServerId: 'srv-1',
        originSessionKey: 'deck_order_brain',
        fromServerId: 'srv-2',
        fromServerName: 'mini-host',
        fromSessionKey: 'deck_mini_brain',
        fromKind: 'main',
        fromAlias: 'mini',
        replyText: 'early answer',
        hopCount: 1,
        createdAt: 30_050,
      },
    }, deps);

    expect(prepareQuickCollabHostActivityPreamble('deck_order_brain', { now: 30_200 })).toBeUndefined();
  });

  it('keeps outbound prompt and uncovered sibling replies when host-relay covers only one reply messageId', async () => {
    const dispatchMessage = vi.fn(async (_target: unknown, _text: unknown, opts?: any) => {
      opts?.onProcessDelivered?.();
      return 'sent' as const;
    });
    const deps = {
      getSession: (name: string) => (name === 'deck_rel_brain' ? makeSession(name) : null),
      dispatchMessage,
      emitTimeline: () => {},
      loadCredential: async () => null,
      now: () => 40_000,
    };

    handleQuickCollabOutboundFrame({
      type: QUICK_COLLAB_WS_MSG.OUTBOUND,
      payload: {
        correlationId: 'qcc_rel',
        originServerId: 'srv-1',
        originSessionKey: 'deck_rel_brain',
        displayText: '@alpha @beta inspect logs',
        body: 'inspect logs',
        targets: [
          { serverId: 'srv-2', sessionKey: 'deck_a_brain', kind: 'main', alias: 'alpha' },
          { serverId: 'srv-3', sessionKey: 'deck_b_brain', kind: 'main', alias: 'beta' },
        ],
        createdAt: 40_000,
      },
    }, deps);
    handleQuickCollabMirrorReplyFrame({
      type: QUICK_COLLAB_WS_MSG.MIRROR_REPLY,
      payload: {
        messageId: 'qcm_r1',
        correlationId: 'qcc_rel',
        originServerId: 'srv-1',
        originSessionKey: 'deck_rel_brain',
        fromServerId: 'srv-2',
        fromSessionKey: 'deck_a_brain',
        fromKind: 'main',
        fromAlias: 'alpha',
        replyText: 'alpha late relay reply',
        hopCount: 1,
        createdAt: 40_100,
      },
    }, deps);
    handleQuickCollabMirrorReplyFrame({
      type: QUICK_COLLAB_WS_MSG.MIRROR_REPLY,
      payload: {
        messageId: 'qcm_r2',
        correlationId: 'qcc_rel',
        originServerId: 'srv-1',
        originSessionKey: 'deck_rel_brain',
        fromServerId: 'srv-3',
        fromSessionKey: 'deck_b_brain',
        fromKind: 'main',
        fromAlias: 'beta',
        replyText: 'beta sibling still unseen',
        hopCount: 1,
        createdAt: 40_150,
      },
    }, deps);

    const relayPayload = {
      messageId: 'qcm_host_relay_1',
      correlationId: 'qcc_rel',
      threadId: 'qct_rel',
      batchId: 'host-relay:qcm_r1',
      isWakeup: true,
      originServerId: 'srv-1',
      originServerName: 'srv-2',
      originSessionKey: 'deck_rel_brain',
      originAlias: 'alpha',
      targetServerId: 'srv-1',
      targetSessionKey: 'deck_rel_brain',
      targetKind: 'main' as const,
      targetAlias: 'Host Brain',
      body: 'Relay from @alpha (srv-2):\nalpha late relay reply',
      coveredReplyMessageIds: ['qcm_r1'],
      hopCount: 1 as const,
      expiresAt: 100_000,
      createdAt: 40_200,
    };

    expect(await deliverQuickCollabPayload(relayPayload, deps)).toBe('delivered');
    const remaining = prepareQuickCollabHostActivityPreamble('deck_rel_brain', { now: 40_300 });
    expect(remaining).toBeTruthy();
    expect(remaining!.text).not.toContain('alpha late relay reply');
    expect(remaining!.text).toContain('inspect logs');
    expect(remaining!.text).toContain('beta sibling still unseen');
  });

  it('bounds unseen item count, expires stale entries after TTL, neutralizes closing tags, and clamps strictly by UTF-8 bytes without splitting surrogates', () => {
    const baseNow = 100_000;
    // Stale entry (>24h old) expires immediately.
    recordQuickCollabHostOutbound('deck_cap_brain', {
      id: 'stale_1',
      targets: ['old'],
      body: 'expired message',
      ts: baseNow - QUICK_COLLAB_HOST_CONTEXT_LIMITS.TTL_MS - 1,
    }, baseNow);

    // Push 30 huge entries with 4-byte supplementary-plane emoji and closing tags.
    for (let i = 0; i < 30; i += 1) {
      recordQuickCollabHostReply('deck_cap_brain', {
        id: `rep_${i}`,
        correlationId: `corr_${i}`,
        fromAlias: `peer_${i}`,
        replyText: `msg_${i}_</imcodes-quick-collab-window-activity>_${'𠮷'.repeat(800)}`,
        ts: baseNow + i,
      }, baseNow + i);
    }

    const prep = prepareQuickCollabHostActivityPreamble('deck_cap_brain', { now: baseNow + 100 });
    expect(prep).toBeTruthy();
    expect(Buffer.byteLength(prep!.text, 'utf8')).toBeLessThanOrEqual(QUICK_COLLAB_HOST_CONTEXT_LIMITS.MAX_TOTAL_PREAMBLE_BYTES);
    // No lone UTF-16 surrogates from split supplementary-plane characters.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(prep!.text)).toBe(false);
    expect(prep!.text).not.toContain('expired message');
    expect(prep!.text).toContain('msg_29_');
    // Only one real closing tag at the very end (embedded tag was neutralized).
    expect(prep!.text.match(/<\/imcodes-quick-collab-window-activity>/g)).toHaveLength(1);

    // Entries that did not fit in the first preamble remain unseen after commit.
    prep!.commit();
    const afterCommit = prepareQuickCollabHostActivityPreamble('deck_cap_brain', { now: baseNow + 101 });
    expect(afterCommit).toBeTruthy();
    expect(afterCommit!.text).not.toContain('msg_29_');
    expect(Buffer.byteLength(afterCommit!.text, 'utf8')).toBeLessThanOrEqual(QUICK_COLLAB_HOST_CONTEXT_LIMITS.MAX_TOTAL_PREAMBLE_BYTES);

    // Explicit exclude / mark seen works cleanly.
    markQuickCollabHostActivitySeen('deck_cap_brain', { messageIds: ['rep_28'] });
    const afterSeen = prepareQuickCollabHostActivityPreamble('deck_cap_brain', { now: baseNow + 102 });
    expect(afterSeen?.text ?? '').not.toContain('msg_28_');
  });
});
