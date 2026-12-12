import { beforeEach, describe, expect, it } from 'vitest';
import type { PendingTransportMessage, TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { clearAllResend, enqueueResend, getResendEntries } from '../../src/daemon/transport-resend-queue.js';
import { preserveTransportRuntimeQueuesToResend } from '../../src/daemon/transport-resend-preservation.js';
import { getTransportQueueStore } from '../../src/daemon/transport-queue-store.js';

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
});
