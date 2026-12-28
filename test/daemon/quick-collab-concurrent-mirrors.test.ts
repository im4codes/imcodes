import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QUICK_COLLAB_LIMITS } from '../../shared/quick-collab-agents.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import {
  __resetQuickCollabDaemonStateForTests,
  activateQuickCollabMirrorTurn,
  deliverQuickCollabPayload,
  getPendingQuickCollabMirrorCount,
  handleQuickCollabTimelineEvent,
  quickCollabDispatchMessageId,
  registerWaitingQuickCollabMirror,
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
});
