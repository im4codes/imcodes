import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { deliverTransportResendEntry } from '../../src/agent/transport-resend-delivery.js';
import {
  clearAllResend,
  drainResend,
  enqueueResend,
  getResendCount,
} from '../../src/daemon/transport-resend-queue.js';

type ResendRuntime = Pick<
  TransportSessionRuntime,
  'appendExternalMessageToActiveTurn' | 'send'
>;

function runtimeHarness() {
  const appendExternalMessageToActiveTurn = vi.fn();
  const send = vi.fn();
  return {
    runtime: { appendExternalMessageToActiveTurn, send } as unknown as ResendRuntime,
    appendExternalMessageToActiveTurn,
    send,
  };
}

describe('transport resend delivery policy', () => {
  beforeEach(() => {
    clearAllResend();
  });

  it('drains consecutive append entries into one active provider query instead of the idle FIFO', async () => {
    const harness = runtimeHarness();
    harness.appendExternalMessageToActiveTurn
      .mockResolvedValueOnce('sent')
      .mockResolvedValueOnce('appended')
      .mockResolvedValueOnce('appended');
    const queuedAt = Date.now();
    for (const marker of ['A', 'B', 'C']) {
      enqueueResend('deck_sub_append_restore', {
        text: marker,
        commandId: `cmd-${marker}`,
        clientMessageId: `msg-${marker}`,
        deliveryMode: 'append',
        queuedAt,
      });
    }

    await expect(drainResend(
      'deck_sub_append_restore',
      (entry) => deliverTransportResendEntry(harness.runtime, entry),
    )).resolves.toBe(3);

    expect(harness.appendExternalMessageToActiveTurn.mock.calls).toEqual([
      ['A', 'msg-A'],
      ['B', 'msg-B'],
      ['C', 'msg-C'],
    ]);
    expect(harness.send).not.toHaveBeenCalled();
    expect(getResendCount('deck_sub_append_restore')).toBe(0);
  });

  it('replays append-mode restore entries through the active provider query, not the idle FIFO', async () => {
    const harness = runtimeHarness();
    harness.appendExternalMessageToActiveTurn.mockResolvedValue('appended');

    await expect(deliverTransportResendEntry(harness.runtime, {
      text: '#shortcut',
      providerText: 'expanded shortcut body',
      commandId: 'cmd-append',
      clientMessageId: 'msg-append',
      deliveryMode: 'append',
      queuedAt: Date.now(),
    })).resolves.toBe('appended');

    expect(harness.appendExternalMessageToActiveTurn).toHaveBeenCalledWith(
      '#shortcut',
      'msg-append',
      undefined,
      undefined,
      { providerText: 'expanded shortcut body' },
    );
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('threads delegation/private routing authority through native append and FIFO fallback', async () => {
    const harness = runtimeHarness();
    harness.appendExternalMessageToActiveTurn.mockResolvedValue('unsupported');
    harness.send.mockReturnValue('queued');
    const delegationReply = { delegationId: 'delegation-resend-private' };
    const entry = {
      text: 'delegation completed',
      commandId: 'cmd-delegation-private',
      clientMessageId: 'msg-delegation-private',
      deliveryMode: 'append' as const,
      activeTurnDeliveryKind: 'delegation_reply' as const,
      delegationReply,
      queuedAt: Date.now(),
    };

    await expect(deliverTransportResendEntry(harness.runtime, entry)).resolves.toBe('queued');
    expect(harness.appendExternalMessageToActiveTurn).toHaveBeenCalledWith(
      entry.text,
      entry.clientMessageId,
      undefined,
      undefined,
      { activeTurnDeliveryKind: 'delegation_reply', delegationReply },
    );
    expect(harness.send).toHaveBeenCalledWith(
      entry.text,
      entry.clientMessageId,
      undefined,
      undefined,
      { deliveryMode: 'append', activeTurnDeliveryKind: 'delegation_reply', delegationReply },
    );
  });

  it('carries the command-mode marker through native append, the FIFO fallback and a plain send', async () => {
    const harness = runtimeHarness();
    harness.appendExternalMessageToActiveTurn.mockResolvedValue('unsupported');
    harness.send.mockReturnValue('queued');
    const entry = {
      text: 'raw command',
      commandId: 'cmd-command-mode',
      clientMessageId: 'msg-command-mode',
      deliveryMode: 'append' as const,
      commandMode: true as const,
      queuedAt: Date.now(),
    };
    await expect(deliverTransportResendEntry(harness.runtime, entry)).resolves.toBe('queued');
    expect(harness.appendExternalMessageToActiveTurn).toHaveBeenCalledWith(
      'raw command', 'msg-command-mode', undefined, undefined, { commandMode: true },
    );
    expect(harness.send).toHaveBeenCalledWith('raw command', 'msg-command-mode', undefined, undefined, { deliveryMode: 'append', commandMode: true });

    // Counterexample: an entry without the marker never gains one.
    harness.send.mockClear();
    await deliverTransportResendEntry(harness.runtime, { ...entry, commandMode: undefined, clientMessageId: 'msg-plain' });
    expect(harness.send.mock.calls[0]![4]).not.toHaveProperty('commandMode');
  });

  it.each(['stale', 'unsupported'] as const)(
    'falls back to the durable runtime FIFO when native append returns %s',
    async (appendResult) => {
      const harness = runtimeHarness();
      harness.appendExternalMessageToActiveTurn.mockResolvedValue(appendResult);
      harness.send.mockReturnValue('queued');

      await expect(deliverTransportResendEntry(harness.runtime, {
        text: 'keep me durable',
        commandId: 'cmd-fallback',
        clientMessageId: 'msg-fallback',
        deliveryMode: 'append',
        supervisionReference: {
          kind: 'implementation_blocker',
          taskId: 'tsk_wake',
          assignmentId: 'asg_worker',
          revision: 'wake-r1',
          exactError: 'auditor unavailable',
        },
        queuedAt: Date.now(),
      })).resolves.toBe('queued');

      expect(harness.appendExternalMessageToActiveTurn).toHaveBeenCalledOnce();
      expect(harness.appendExternalMessageToActiveTurn).toHaveBeenCalledWith(
        'keep me durable',
        'msg-fallback',
        expect.objectContaining({
          kind: 'implementation_blocker',
          taskId: 'tsk_wake',
          assignmentId: 'asg_worker',
        }),
      );
      expect(harness.send).toHaveBeenCalledWith(
        'keep me durable',
        'msg-fallback',
        undefined,
        undefined,
        {
          deliveryMode: 'append',
          supervisionReference: {
            kind: 'implementation_blocker',
            taskId: 'tsk_wake',
            assignmentId: 'asg_worker',
            revision: 'wake-r1',
            exactError: 'auditor unavailable',
          },
        },
      );
    },
  );

  it('accepts durable append staging without sending or enqueueing the same restore row twice', async () => {
    const harness = runtimeHarness();
    harness.appendExternalMessageToActiveTurn.mockResolvedValue('queued');
    await expect(deliverTransportResendEntry(harness.runtime, {
      text: '等待接纳', commandId: 'owned-once', deliveryMode: 'append', queuedAt: Date.now(),
    })).resolves.toBe('queued');
    expect(harness.appendExternalMessageToActiveTurn).toHaveBeenCalledOnce();
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('propagates temporary authority unavailability without falling back or fabricating delivery', async () => {
    const harness = runtimeHarness();
    harness.appendExternalMessageToActiveTurn.mockResolvedValue('retry');

    await expect(deliverTransportResendEntry(harness.runtime, {
      text: 'retry exact control row',
      commandId: 'cmd-retry',
      clientMessageId: 'msg-retry',
      deliveryMode: 'append',
      queuedAt: Date.now(),
    })).resolves.toBe('retry');
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('keeps attachment-bearing restore entries on the ordinary supported path', async () => {
    const harness = runtimeHarness();
    harness.send.mockReturnValue('sent');
    const attachment = {
      id: 'attachment-1',
      daemonPath: '/tmp/example.png',
      type: 'image' as const,
      mime: 'image/png',
    };

    await expect(deliverTransportResendEntry(harness.runtime, {
      text: 'inspect image',
      commandId: 'cmd-image',
      deliveryMode: 'append',
      attachments: [attachment],
      queuedAt: Date.now(),
    })).resolves.toBe('sent');

    expect(harness.appendExternalMessageToActiveTurn).not.toHaveBeenCalled();
    expect(harness.send).toHaveBeenCalledWith(
      'inspect image',
      'cmd-image',
      [attachment],
      undefined,
      { deliveryMode: 'append' },
    );
  });

  it('rehydrates a queued cron registration through the system-contract path', async () => {
    const harness = runtimeHarness();
    harness.send.mockReturnValue('sent');
    const registeredSystemContract = {
      contractId: 'supervision_cron_control_v1',
      signature: 'cron-v1-body',
      body: '{"contractId":"supervision_cron_control_v1","authoritative":{"taskBody":"inspect"}}',
    };

    await expect(deliverTransportResendEntry(harness.runtime, {
      text: 'compact cron ref',
      commandId: 'cron-command',
      clientMessageId: 'cron-message',
      deliveryMode: 'append',
      registeredSystemContract,
      queuedAt: Date.now(),
    })).resolves.toBe('sent');

    expect(harness.appendExternalMessageToActiveTurn).not.toHaveBeenCalled();
    expect(harness.send).toHaveBeenCalledWith(
      'compact cron ref',
      'cron-message',
      undefined,
      undefined,
      { deliveryMode: 'append', registeredSystemContract },
    );
  });

  it('forwards askToolUseId and askAnswerCommandId through native append and FIFO fallback', async () => {
    const harness = runtimeHarness();
    harness.appendExternalMessageToActiveTurn.mockResolvedValue('appended');

    // Non-askAnswer append entry carrying ask attribution forwards both fields through native append
    await expect(deliverTransportResendEntry(harness.runtime, {
      text: 'Approved option',
      commandId: 'cmd-ask-append',
      clientMessageId: 'msg-ask-append',
      deliveryMode: 'append',
      askToolUseId: 'toolu_resend_1',
      askAnswerCommandId: 'cmd-ask-append',
      queuedAt: Date.now(),
    })).resolves.toBe('appended');

    expect(harness.appendExternalMessageToActiveTurn).toHaveBeenCalledWith(
      'Approved option',
      'msg-ask-append',
      undefined,
      undefined,
      {
        askToolUseId: 'toolu_resend_1',
        askAnswerCommandId: 'cmd-ask-append',
      },
    );

    // askAnswer: true stays off native append and routes via FIFO with queuePlacement: 'front' + attribution
    const fifoHarness = runtimeHarness();
    fifoHarness.send.mockReturnValue('queued');
    await expect(deliverTransportResendEntry(fifoHarness.runtime, {
      text: 'Fallback option',
      commandId: 'cmd-ask-fifo',
      clientMessageId: 'msg-ask-fifo',
      deliveryMode: 'append',
      askAnswer: true,
      askToolUseId: 'toolu_resend_2',
      askAnswerCommandId: 'cmd-ask-fifo',
      queuedAt: Date.now(),
    })).resolves.toBe('queued');

    expect(fifoHarness.appendExternalMessageToActiveTurn).not.toHaveBeenCalled();
    expect(fifoHarness.send).toHaveBeenCalledWith(
      'Fallback option',
      'msg-ask-fifo',
      undefined,
      undefined,
      {
        deliveryMode: 'append',
        queuePlacement: 'front',
        askAnswer: true,
        askToolUseId: 'toolu_resend_2',
        askAnswerCommandId: 'cmd-ask-fifo',
      },
    );

    // Async card reply keeps askAnswer/askAsyncAnswer correlation without cutting queuePlacement: 'front'
    const asyncHarness = runtimeHarness();
    asyncHarness.send.mockReturnValue('queued');
    await expect(deliverTransportResendEntry(asyncHarness.runtime, {
      text: 'Old async card option',
      commandId: 'cmd-ask-async',
      clientMessageId: 'msg-ask-async',
      deliveryMode: 'append',
      askAnswer: true,
      askAsyncAnswer: true,
      askToolUseId: 'toolu_async_a',
      askAnswerCommandId: 'cmd-ask-async',
      queuedAt: Date.now(),
    })).resolves.toBe('queued');

    expect(asyncHarness.appendExternalMessageToActiveTurn).not.toHaveBeenCalled();
    expect(asyncHarness.send).toHaveBeenCalledWith(
      'Old async card option',
      'msg-ask-async',
      undefined,
      undefined,
      {
        deliveryMode: 'append',
        askAnswer: true,
        askAsyncAnswer: true,
        askToolUseId: 'toolu_async_a',
        askAnswerCommandId: 'cmd-ask-async',
      },
    );
  });

  it('preserves nonEvictable/preserveExistingOnFull across both native append and FIFO fallback resend metadata', async () => {
    const appendHarness = runtimeHarness();
    appendHarness.appendExternalMessageToActiveTurn.mockResolvedValue('queued');
    await expect(deliverTransportResendEntry(appendHarness.runtime, {
      text: 'protected append',
      commandId: 'cmd-prot-append',
      clientMessageId: 'msg-prot-append',
      deliveryMode: 'append',
      nonEvictable: true,
      queuedAt: Date.now(),
    })).resolves.toBe('queued');
    expect(appendHarness.appendExternalMessageToActiveTurn).toHaveBeenCalledWith(
      'protected append',
      'msg-prot-append',
      undefined,
      undefined,
      { nonEvictable: true },
    );

    const fallbackHarness = runtimeHarness();
    fallbackHarness.send.mockReturnValue('queued');
    await expect(deliverTransportResendEntry(fallbackHarness.runtime, {
      text: 'protected fallback',
      commandId: 'cmd-prot-fb',
      clientMessageId: 'msg-prot-fb',
      deliveryMode: 'queue',
      preserveExistingOnFull: true,
      queuedAt: Date.now(),
    })).resolves.toBe('queued');
    expect(fallbackHarness.send).toHaveBeenCalledWith(
      'protected fallback',
      'msg-prot-fb',
      undefined,
      undefined,
      { deliveryMode: 'queue', nonEvictable: true },
    );
  });
});
