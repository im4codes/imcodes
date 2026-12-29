import { beforeEach, describe, expect, it } from 'vitest';
import type { PendingTransportMessage, TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { clearAllResend, drainResend, enqueueDurableResend, enqueueResend, getResendEntries, MAX_RESEND_ENTRIES } from '../../src/daemon/transport-resend-queue.js';
import { preserveTransportRuntimeQueuesToResend } from '../../src/daemon/transport-resend-preservation.js';
import { getTransportQueueStore } from '../../src/daemon/transport-queue-store.js';
import { deliverTransportResendEntry } from '../../src/agent/transport-resend-delivery.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { PROVIDER_CANCEL_ORIGINS } from '../../src/agent/transport-provider.js';

function runtimeSnapshot(
  activeDispatchEntries: PendingTransportMessage[],
  pendingEntries: PendingTransportMessage[],
): TransportSessionRuntime {
  return {
    activeDispatchEntries,
    pendingEntries,
  } as unknown as TransportSessionRuntime;
}

describe('preserveTransportRuntimeQueuesToResend', () => {
  beforeEach(() => {
    clearAllResend();
  });

  it('preserves active entries before pending entries without reordering', () => {
    const sharedActor = {
      actorUserId: 'shared-user',
      actorDisplayName: 'Shared User',
      effectiveActorRole: 'participant',
      origin: 'shared-tab',
      actionId: 'action-1',
      primaryShareId: 'share-1',
      authorizedAt: 1,
      snapshot: {
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_preserve_brain' },
        effectiveRole: 'participant',
        historyCutoffAt: 1,
        authorizedAt: 1,
        primaryShareId: 'share-1',
        coveringShareIds: ['share-1'],
        expiresAt: null,
        nextCoverageRecheckAt: null,
      },
    };
    const runtime = runtimeSnapshot(
      [{
        clientMessageId: 'cmd-active', text: 'active turn', messagePreamble: 'active context', sharedActor,
        registeredSystemContract: {
          contractId: 'supervision_cron_control_v1', signature: 'body-v1', body: 'authoritative cron body',
        },
      }],
      [
        { clientMessageId: 'cmd-pending-1', text: 'queued one' },
        { clientMessageId: 'cmd-pending-2', text: 'queued two', messagePreamble: 'queued context' },
      ],
    );

    const result = preserveTransportRuntimeQueuesToResend('deck_preserve_brain', runtime);

    expect(result).toMatchObject({
      beforeCount: 0,
      afterCount: 3,
      preservedCount: 3,
      activeCount: 1,
      pendingCount: 2,
    });
    expect(getResendEntries('deck_preserve_brain')).toEqual([
      expect.objectContaining({
        commandId: 'cmd-active', text: 'active turn', messagePreamble: 'active context', sharedActor,
        registeredSystemContract: expect.objectContaining({
          contractId: 'supervision_cron_control_v1', body: 'authoritative cron body',
        }),
      }),
      expect.objectContaining({ commandId: 'cmd-pending-1', text: 'queued one' }),
      expect.objectContaining({ commandId: 'cmd-pending-2', text: 'queued two', messagePreamble: 'queued context' }),
    ]);
  });

  it('keeps the command-mode marker when a runtime queue is preserved across a relaunch', () => {
    const runtime = {
      activeDispatchEntriesForResend: [{ clientMessageId: 'cmd-active-command', text: 'active raw command', commandMode: true }],
      pendingEntriesForResend: [
        { clientMessageId: 'cmd-pending-command', text: 'pending raw command', commandMode: true },
        { clientMessageId: 'cmd-pending-plain', text: 'plain' },
      ],
    } as unknown as TransportSessionRuntime;

    preserveTransportRuntimeQueuesToResend('deck_preserve_command', runtime);

    const entries = getResendEntries('deck_preserve_command');
    expect(entries.map((entry) => entry.commandId)).toEqual(['cmd-active-command', 'cmd-pending-command', 'cmd-pending-plain']);
    expect(entries[0]).toMatchObject({ commandMode: true });
    expect(entries[1]).toMatchObject({ commandMode: true });
    expect(entries[2]).not.toHaveProperty('commandMode');
  });

  it('dedupes against existing resend entries and within the runtime snapshot', () => {
    enqueueResend('deck_preserve_brain', {
      text: 'already queued',
      commandId: 'cmd-active',
      queuedAt: Date.now(),
    });
    const runtime = runtimeSnapshot(
      [{ clientMessageId: 'cmd-active', text: 'active duplicate' }],
      [
        { clientMessageId: 'cmd-pending', text: 'queued once' },
        { clientMessageId: 'cmd-pending', text: 'queued duplicate' },
      ],
    );

    const result = preserveTransportRuntimeQueuesToResend('deck_preserve_brain', runtime);

    expect(result).toMatchObject({
      beforeCount: 1,
      afterCount: 2,
      preservedCount: 1,
      activeCount: 1,
      pendingCount: 2,
      rejectedCount: 1,
    });
    expect(getResendEntries('deck_preserve_brain').map((entry) => entry.commandId)).toEqual([
      'cmd-active',
      'cmd-pending',
    ]);
    expect(getResendEntries('deck_preserve_brain').map((entry) => entry.text)).toEqual([
      'already queued',
      'queued once',
    ]);
  });

  it('does not resurrect an accepted active entry after a restart/upgrade preservation pass', () => {
    const sessionName = 'deck_preserve_accepted';
    const store = getTransportQueueStore();
    store.enqueue({
      sessionName,
      clientMessageId: 'accepted-active',
      commandId: 'accepted-active',
      text: 'already accepted',
      privateMaterialJson: JSON.stringify({ clientMessageId: 'accepted-active', text: 'already accepted' }),
    });
    store.finalizeSent(sessionName, 'accepted-active', 'accepted-frame');

    const result = preserveTransportRuntimeQueuesToResend(sessionName, runtimeSnapshot(
      [{ clientMessageId: 'accepted-active', text: 'already accepted' }],
      [],
    ));

    expect(result.preservedCount).toBe(0);
    expect(getResendEntries(sessionName)).toEqual([]);
    expect(store.readSnapshot(sessionName).pendingMessageEntries).toEqual([]);
  });

  it('quarantines an unexpired active handoff instead of copying it into resend memory', () => {
    const sessionName = 'deck_preserve_inflight';
    const store = getTransportQueueStore();
    store.enqueue({
      sessionName,
      clientMessageId: 'inflight-active',
      commandId: 'inflight-active',
      text: 'provider boundary unknown',
      privateMaterialJson: JSON.stringify({ clientMessageId: 'inflight-active', text: 'provider boundary unknown' }),
    });
    expect(store.markHandoffInFlight(sessionName, ['inflight-active'], 60_000)).toHaveLength(1);

    const result = preserveTransportRuntimeQueuesToResend(sessionName, runtimeSnapshot(
      [{ clientMessageId: 'inflight-active', text: 'provider boundary unknown' }],
      [],
    ));

    expect(result.preservedCount).toBe(0);
    expect(getResendEntries(sessionName)).toEqual([]);
    expect(store.readSnapshot(sessionName).pendingMessageEntries[0]).toEqual(
      expect.objectContaining({ clientMessageId: 'inflight-active', status: 'handoff_inflight' }),
    );
  });

  it('preserves every private authority field while making peer-audit lifetime explicit', () => {
    const supervisionReference = {
      kind: 'implementation_blocker' as const,
      taskId: 'tsk-private-authority',
      assignmentId: 'asg-private-authority',
      exactError: 'automatic audit routing blocked',
      revision: 'private-authority-r1',
    };
    const runtime = runtimeSnapshot([], [
      {
        clientMessageId: 'private-supervision',
        text: 'supervision wake',
        deliveryMode: 'append',
        activeTurnDeliveryKind: 'mcp_message',
        supervisionReference,
      },
      {
        clientMessageId: 'private-delegation',
        text: 'delegation completed',
        deliveryMode: 'append',
        activeTurnDeliveryKind: 'delegation_reply',
        delegationReply: { delegationId: 'delegation-private-1' },
      },
      {
        clientMessageId: 'private-peer-audit',
        text: 'peer audit brief',
        peerAudit: { contractVersion: 'v1', attemptHash: 'attempt-private-1' },
      },
    ]);

    expect(preserveTransportRuntimeQueuesToResend('deck_preserve_private', runtime))
      .toMatchObject({ preservedCount: 3, rejectedCount: 0 });
    expect(getResendEntries('deck_preserve_private')).toEqual([
      expect.objectContaining({
        clientMessageId: 'private-supervision',
        activeTurnDeliveryKind: 'mcp_message',
        supervisionReference,
      }),
      expect.objectContaining({
        clientMessageId: 'private-delegation',
        activeTurnDeliveryKind: 'delegation_reply',
        delegationReply: { delegationId: 'delegation-private-1' },
      }),
      expect.objectContaining({
        clientMessageId: 'private-peer-audit',
        peerAudit: { contractVersion: 'v1', attemptHash: 'attempt-private-1' },
      }),
    ]);
    for (const clientMessageId of ['private-supervision', 'private-delegation', 'private-peer-audit']) {
      const material = JSON.parse(
        getTransportQueueStore().readPrivateDispatchMaterial('deck_preserve_private', clientMessageId) ?? '{}',
      ) as Record<string, unknown>;
      expect(material).toMatchObject(
        clientMessageId === 'private-supervision'
          ? { activeTurnDeliveryKind: 'mcp_message', supervisionReference }
          : clientMessageId === 'private-delegation'
            ? { activeTurnDeliveryKind: 'delegation_reply', delegationReply: { delegationId: 'delegation-private-1' } }
            : { peerAudit: { contractVersion: 'v1', attemptHash: 'attempt-private-1' } },
      );
    }
    // Peer-audit rows deliberately remain process-local authority: persistence
    // lets an in-process relaunch preserve them, while restart rehydration's
    // existing scrubPeerAuditOrphans gate removes them if the controller died.
  });

  it('preserves askQuestionBlocked, askAnswer, and appendFallbackReason across existing SQLite replay without idempotency_conflict', () => {
    const sessionName = 'deck_preserve_ask_policy';
    const store = getTransportQueueStore();
    store.enqueue({
      sessionName,
      clientMessageId: 'ask-blocked-existing',
      commandId: 'ask-blocked-existing',
      text: 'deferred notice',
      privateMaterialJson: JSON.stringify({
        clientMessageId: 'ask-blocked-existing',
        text: 'deferred notice',
        askQuestionBlocked: true,
      }),
    });
    store.enqueue({
      sessionName,
      clientMessageId: 'ask-answer-existing',
      commandId: 'ask-answer-existing',
      text: 'selected option',
      privateMaterialJson: JSON.stringify({
        clientMessageId: 'ask-answer-existing',
        text: 'selected option',
        askAnswer: true,
      }),
    });
    store.enqueue({
      sessionName,
      clientMessageId: 'append-fallback-existing',
      commandId: 'append-fallback-existing',
      text: 'fallback append notice',
      privateMaterialJson: JSON.stringify({
        clientMessageId: 'append-fallback-existing',
        text: 'fallback append notice',
        appendFallbackReason: 'unsupported',
      }),
    });

    const runtime = runtimeSnapshot([], [
      { clientMessageId: 'ask-blocked-existing', text: 'deferred notice', askQuestionBlocked: true },
      { clientMessageId: 'ask-answer-existing', text: 'selected option', askAnswer: true },
      { clientMessageId: 'append-fallback-existing', text: 'fallback append notice', appendFallbackReason: 'unsupported' },
    ]);

    expect(preserveTransportRuntimeQueuesToResend(sessionName, runtime))
      .toMatchObject({ preservedCount: 3, rejectedCount: 0 });
    expect(getResendEntries(sessionName)).toEqual([
      expect.objectContaining({ clientMessageId: 'ask-blocked-existing', askQuestionBlocked: true }),
      expect.objectContaining({ clientMessageId: 'ask-answer-existing', askAnswer: true }),
      expect.objectContaining({ clientMessageId: 'append-fallback-existing', appendFallbackReason: 'unsupported' }),
    ]);
  });

  it('preserves askToolUseId and askAnswerCommandId across runtime preservation and SQLite replay without idempotency_conflict', () => {
    const sessionName = 'deck_preserve_ask_attribution';
    const store = getTransportQueueStore();
    store.enqueue({
      sessionName,
      clientMessageId: 'ask-answer-attr-existing',
      commandId: 'ask-answer-attr-existing',
      text: 'Existing choice',
      privateMaterialJson: JSON.stringify({
        clientMessageId: 'ask-answer-attr-existing',
        text: 'Existing choice',
        askAnswer: true,
        askToolUseId: 'toolu_existing_attr',
        askAnswerCommandId: 'cmd-ask-attr-existing',
      }),
    });

    const runtime = runtimeSnapshot([], [
      {
        clientMessageId: 'ask-answer-attr-existing',
        text: 'Existing choice',
        askAnswer: true,
        askToolUseId: 'toolu_existing_attr',
        askAnswerCommandId: 'cmd-ask-attr-existing',
      },
      {
        clientMessageId: 'ask-answer-attr-new',
        text: 'New choice',
        askAnswer: true,
        askToolUseId: 'toolu_new_attr',
        askAnswerCommandId: 'cmd-ask-attr-new',
      },
    ]);

    expect(preserveTransportRuntimeQueuesToResend(sessionName, runtime))
      .toMatchObject({ preservedCount: 2, rejectedCount: 0 });
    expect(getResendEntries(sessionName)).toEqual([
      expect.objectContaining({
        clientMessageId: 'ask-answer-attr-existing',
        askAnswer: true,
        askToolUseId: 'toolu_existing_attr',
        askAnswerCommandId: 'cmd-ask-attr-existing',
      }),
      expect.objectContaining({
        clientMessageId: 'ask-answer-attr-new',
        askAnswer: true,
        askToolUseId: 'toolu_new_attr',
        askAnswerCommandId: 'cmd-ask-attr-new',
      }),
    ]);
  });

  it('preserves targetMachineNodeId, attachments, and askQuestionAutoNudge from real SQLite enqueueDurableResend through runtime kill and single drain delivery', async () => {
    const sessionName = 'deck_preserve_target_node_real';
    const recipient = { sessionInstanceId: 'inst-target-1', runtimeEpoch: 'epoch-target-1' };
    const attachment = { path: '/tmp/target.png', name: 'target.png', mimeType: 'image/png', size: 42 };
    const store = getTransportQueueStore();
    store.reset(sessionName, 'user_clear');

    const enqueued = enqueueDurableResend(sessionName, {
      recipient,
      clientMessageId: 'msg-target-node-1',
      commandId: 'msg-target-node-1',
      text: 'run remote targeted command',
      targetMachineNodeId: '1234567890',
      attachments: [attachment],
      askQuestionAutoNudge: true,
      queuedAt: Date.now(),
    });
    expect(enqueued.accepted).toBe(true);

    const provider = {
      id: 'agy-sdk',
      connectionMode: 'local-sdk' as const,
      sessionOwnership: 'provider' as const,
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: true,
        multiTurn: true,
        attachments: true,
      },
      connect: async () => {},
      disconnect: async () => {},
      createSession: async () => 'sid-target-1',
      endSession: async () => {},
      cancel: async () => {},
      send: async () => {},
      onDelta: () => () => {},
      onComplete: () => () => {},
      onError: () => () => {},
      onStatus: () => () => {},
      onToolCall: () => () => {},
    };
    const oldRuntime = new TransportSessionRuntime(provider, sessionName, recipient);
    await oldRuntime.initialize({
      sessionKey: sessionName,
      sessionInstanceId: recipient.sessionInstanceId,
      runtimeEpoch: recipient.runtimeEpoch,
    });
    // Rehydrate durable row into oldRuntime's in-memory pending queue.
    expect(oldRuntime.rehydratePendingFromStore('startup')).toBe(1);

    const result = preserveTransportRuntimeQueuesToResend(sessionName, oldRuntime, {
      includeActive: false,
      preserveExistingOnFull: true,
    });
    expect(result).toMatchObject({
      preservedCount: 1,
      rejectedCount: 0,
      evictedCount: 0,
      afterCount: 1,
    });

    await oldRuntime.kill({
      preserveTransportQueue: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });

    // Durable row survives kill(preserveTransportQueue: true) and drains once with full metadata.
    const deliveredCalls: Array<{ text: string; id: string; attachments: unknown; metadata: unknown }> = [];
    const mockNewRuntime = {
      appendExternalMessageToActiveTurn: async () => 'fallback' as const,
      send: (text: string, id?: string, attachments?: unknown, _preamble?: string, metadata?: unknown) => {
        deliveredCalls.push({ text, id: id ?? '', attachments, metadata });
        return 'sent' as const;
      },
    };
    const dispatched = await drainResend(
      sessionName,
      (entry, ownership) => deliverTransportResendEntry(mockNewRuntime, entry, ownership),
      undefined,
      undefined,
      undefined,
      recipient,
    );
    expect(dispatched).toBe(1);
    expect(deliveredCalls).toHaveLength(1);
    expect(deliveredCalls[0]).toMatchObject({
      text: 'run remote targeted command',
      id: 'msg-target-node-1',
      attachments: [attachment],
      metadata: expect.objectContaining({
        targetMachineNodeId: '1234567890',
        askQuestionAutoNudge: true,
      }),
    });
  });

  it('refuses overflow without evicting existing entries when preserveExistingOnFull is true', () => {
    const sessionName = 'deck_preserve_full_guard';
    const store = getTransportQueueStore();
    store.reset(sessionName, 'user_clear');
    for (let i = 0; i < MAX_RESEND_ENTRIES; i++) {
      const res = enqueueResend(sessionName, {
        text: `existing-${i}`,
        commandId: `exist-${i}`,
        clientMessageId: `exist-${i}`,
        queuedAt: Date.now(),
      });
      expect(res.accepted).toBe(true);
    }
    const overflow = preserveTransportRuntimeQueuesToResend(
      sessionName,
      runtimeSnapshot([], [{ clientMessageId: 'overflow-1', text: 'new msg' }]),
      { includeActive: false, preserveExistingOnFull: true },
    );
    expect(overflow.rejectedCount).toBe(1);
    expect(overflow.evictedCount).toBe(0);
    expect(getResendEntries(sessionName).map((e) => e.clientMessageId)).toContain('exist-0');
    expect(getResendEntries(sessionName).map((e) => e.clientMessageId)).not.toContain('overflow-1');
  });

  it('preserves restoreAppendAfterAsk alongside askQuestionBlocked across resend preservation and delivery metadata', async () => {
    const sessionName = 'deck_test_preserve_restore_append';
    clearAllResend();
    const runtime = {
      activeDispatchEntriesForResend: [],
      pendingEntriesForResend: [
        {
          clientMessageId: 'ra-1',
          text: 'human deferred append',
          askQuestionBlocked: true as const,
          restoreAppendAfterAsk: true as const,
        },
      ],
    } as unknown as TransportSessionRuntime;

    preserveTransportRuntimeQueuesToResend(sessionName, runtime);
    const preserved = getResendEntries(sessionName);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]).toMatchObject({
      clientMessageId: 'ra-1',
      askQuestionBlocked: true,
      restoreAppendAfterAsk: true,
    });

    const sendCalls: Array<unknown[]> = [];
    const fakeRuntime = {
      appendExternalMessageToActiveTurn: async () => 'unsupported' as const,
      send: (...args: unknown[]) => {
        sendCalls.push(args);
        return 'queued' as const;
      },
    };
    const outcome = await deliverTransportResendEntry(fakeRuntime, preserved[0]!);
    expect(outcome).toBe('queued');
    expect(sendCalls[0]?.[4]).toMatchObject({
      askQuestionBlocked: true,
      restoreAppendAfterAsk: true,
    });
  });

  it('preserves quickCollabWakeupCoverage across runtime loss (both fresh preserve and existing-row comparison)', async () => {
    const coverage = { messageIds: ['qcm_r1'], correlationIds: ['qcc_1'] };
    const sessionFresh = 'deck_preserve_wk_fresh';
    clearAllResend();
    const freshRuntime = {
      activeDispatchEntriesForResend: [],
      pendingEntriesForResend: [
        {
          clientMessageId: 'wk-1',
          text: 'fanin wakeup body',
          quickCollabWakeupCoverage: coverage,
        },
      ],
    } as unknown as TransportSessionRuntime;

    const freshResult = preserveTransportRuntimeQueuesToResend(sessionFresh, freshRuntime);
    expect(freshResult.preservedCount).toBe(1);
    const preserved = getResendEntries(sessionFresh);
    expect(preserved[0]?.quickCollabWakeupCoverage).toEqual(coverage);

    const sendCalls: Array<unknown[]> = [];
    const fakeRuntime = {
      appendExternalMessageToActiveTurn: async () => 'unsupported' as const,
      send: (...args: unknown[]) => {
        sendCalls.push(args);
        return 'queued' as const;
      },
    };
    await deliverTransportResendEntry(fakeRuntime, preserved[0]!);
    expect(sendCalls[0]?.[4]).toMatchObject({ quickCollabWakeupCoverage: coverage });

    // Existing row branch: matching coverage succeeds, mismatched coverage is rejected.
    const sessionExisting = 'deck_preserve_wk_existing';
    clearAllResend();
    enqueueResend(sessionExisting, {
      text: 'fanin wakeup body',
      commandId: 'wk-legacy',
      clientMessageId: 'wk-legacy-canonical',
      quickCollabWakeupCoverage: coverage,
      queuedAt: Date.now(),
    });
    const mismatchedRuntime = {
      activeDispatchEntriesForResend: [],
      pendingEntriesForResend: [
        {
          clientMessageId: 'wk-legacy',
          text: 'fanin wakeup body',
          quickCollabWakeupCoverage: { messageIds: ['qcm_other'], correlationIds: ['qcc_1'] },
        },
      ],
    } as unknown as TransportSessionRuntime;
    const mismatchResult = preserveTransportRuntimeQueuesToResend(sessionExisting, mismatchedRuntime);
    expect(mismatchResult.rejectedCount).toBe(1);

    const matchingRuntime = {
      activeDispatchEntriesForResend: [],
      pendingEntriesForResend: [
        {
          clientMessageId: 'wk-legacy',
          text: 'fanin wakeup body',
          quickCollabWakeupCoverage: coverage,
        },
      ],
    } as unknown as TransportSessionRuntime;
    const matchResult = preserveTransportRuntimeQueuesToResend(sessionExisting, matchingRuntime);
    expect(matchResult.rejectedCount).toBe(0);
  });
});
