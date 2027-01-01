import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAllResend,
  drainResend,
  enqueueResend,
  expireResendEntries,
  getFreshResendEntries,
  listFreshResendQueues,
} from '../../src/daemon/transport-resend-queue.js';
import {
  getTransportQueueStore,
  resetTransportQueueStoreForTests,
} from '../../src/daemon/transport-queue-store.js';
import {
  buildCronCommandId,
  CRON_COMPLETION_POLICY,
  CRON_CONTROL_CONTRACT,
} from '../../shared/cron-types.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import {
  TransportSessionRuntime,
  type TransportProvider,
} from '../../src/agent/transport-session-runtime.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';

describe('cron idle-wait queue non-expiry and coalescing invariants', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-cron-idle-inv-'));
    resetTransportQueueStoreForTests({ dbPath: join(tempDir, 'queue.sqlite') });
    clearAllResend();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearAllResend();
    resetTransportQueueStoreForTests();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps cron and noExpiry resend entries alive past 3 hours while expiring ordinary entries at 5m, and coalesces at capacity without evicting unrelated entries', async () => {
    const baseNow = 1_700_000_000_000;
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const session = 'deck_proj_resend_cron';

    // 1. Enqueue an ordinary entry and a cron entry with non-expiry
    expect(enqueueResend(session, {
      text: 'ordinary message',
      commandId: 'ordinary-1',
      clientMessageId: 'ordinary-1',
      queuedAt: baseNow,
    }).accepted).toBe(true);

    const cronRes1 = enqueueResend(session, {
      text: 'cron fire 1',
      commandId: buildCronCommandId('job-alpha', 'exec-1', 1),
      clientMessageId: buildCronCommandId('job-alpha', 'exec-1', 1),
      queuedAt: baseNow,
      noExpiry: true,
    });
    expect(cronRes1.accepted).toBe(true);

    // 2. Advance 3 hours: ordinary expires, cron survives across ALL resend views and expire sweep
    dateSpy.mockReturnValue(baseNow + 3 * 60 * 60 * 1000);
    expect(getFreshResendEntries(session).map((e) => e.text)).toEqual(['cron fire 1']);
    expect(listFreshResendQueues().find((q) => q.sessionName === session)?.entries.map((e) => e.text)).toEqual(['cron fire 1']);
    expireResendEntries();
    expect(getFreshResendEntries(session).map((e) => e.text)).toEqual(['cron fire 1']);

    // 3. Second fire of same jobId supersedes first and drains cleanly even after 3 hours
    const cronRes2 = enqueueResend(session, {
      text: 'cron fire 2',
      commandId: buildCronCommandId('job-alpha', 'exec-2', 1),
      clientMessageId: buildCronCommandId('job-alpha', 'exec-2', 1),
      queuedAt: baseNow + 3 * 60 * 60 * 1000,
    });
    expect(cronRes2.accepted).toBe(true);
    expect(getFreshResendEntries(session).map((e) => e.text)).toEqual(['cron fire 2']);

    const dispatched: string[] = [];
    const drained = await drainResend(session, (entry) => {
      dispatched.push(entry.text);
      return 'sent';
    });
    expect(drained).toBe(1);
    expect(dispatched).toEqual(['cron fire 2']);

    // 4. Fill resend queue to MAX_RESEND_ENTRIES (10) with 9 ordinary + 1 cron entry;
    //    coalescing the same cron jobId must NOT fail with capacity_exhausted or evict any ordinary entry.
    const capSession = 'deck_proj_resend_cap';
    const nowCap = baseNow + 4 * 60 * 60 * 1000;
    dateSpy.mockReturnValue(nowCap);
    for (let i = 0; i < 9; i += 1) {
      expect(enqueueResend(capSession, {
        text: `user-${i}`,
        commandId: `u-${i}`,
        clientMessageId: `u-${i}`,
        queuedAt: nowCap,
      }).accepted).toBe(true);
    }
    expect(enqueueResend(capSession, {
      text: 'cron-cap-1',
      commandId: buildCronCommandId('job-cap', 'e1', 1),
      clientMessageId: buildCronCommandId('job-cap', 'e1', 1),
      queuedAt: nowCap,
    }).accepted).toBe(true);
    const coalesceAtCap = enqueueResend(capSession, {
      text: 'cron-cap-2',
      commandId: buildCronCommandId('job-cap', 'e2', 1),
      clientMessageId: buildCronCommandId('job-cap', 'e2', 1),
      queuedAt: nowCap,
    });
    expect(coalesceAtCap.accepted).toBe(true);
    const capTexts = getFreshResendEntries(capSession).map((e) => e.text);
    expect(capTexts).toHaveLength(10);
    expect(capTexts).toContain('user-0');
    expect(capTexts).toContain('cron-cap-2');
    expect(capTexts).not.toContain('cron-cap-1');
  });

  it('exempts cron delegation envelopes from expireStaleDelegationEntries and cleans queue_private_material on supersede', () => {
    const store = getTransportQueueStore();
    const session = 'deck_proj_store_cron';
    const baseNow = 1_700_000_000_000;
    const delegationText = '<imcodes-agent-delegation-sender-v1>\nscheduled check';

    store.enqueue({
      sessionName: session,
      clientMessageId: 'non-cron-del-1',
      commandId: 'send-1',
      text: delegationText,
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
      privateMaterialJson: JSON.stringify({ secret: 'ordinary' }),
      now: baseNow,
    });
    const cronId1 = buildCronCommandId('job-del', 'exec-1');
    store.enqueue({
      sessionName: session,
      clientMessageId: cronId1,
      commandId: cronId1,
      text: delegationText,
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
      privateMaterialJson: JSON.stringify({ secret: 'cron-old', noExpiry: true }),
      now: baseNow,
    });
    const cronId2 = buildCronCommandId('job-del', 'exec-2');
    store.enqueue({
      sessionName: session,
      clientMessageId: cronId2,
      commandId: cronId2,
      text: delegationText,
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
      privateMaterialJson: JSON.stringify({ secret: 'cron-new', noExpiry: true }),
      now: baseNow + 1_000,
    });

    // Old cron row's private material must be removed on supersede
    const db = (store as unknown as { db: { prepare: (sql: string) => { get: (...args: unknown[]) => unknown } } }).db;
    expect(db.prepare('SELECT client_message_id FROM queue_private_material WHERE client_message_id = ?').get(cronId1)).toBeUndefined();
    expect(db.prepare('SELECT client_message_id FROM queue_private_material WHERE client_message_id = ?').get(cronId2)).toBeTruthy();

    // Advance 3 hours and run stale delegation expiry
    const expired = store.expireStaleDelegationEntries(baseNow + 3 * 60 * 60 * 1000, 60_000);
    expect(expired.map((row) => row.clientMessageId)).toEqual(['non-cron-del-1']);
    const pendingIds = store.readSnapshot(session).pendingMessageEntries.map((e) => e.clientMessageId);
    expect(pendingIds).toEqual([cronId2]);
  });

  it('coalesces queued transport cron fires with superseded failure event, survives restart rehydration, and emits exactly one user.message card on delivery', async () => {
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsub = timelineEmitter.on((ev) => {
      if (ev.sessionId === 'deck_proj_rt_cron') {
        emitted.push({ type: ev.type, payload: ev.payload as Record<string, unknown> });
      }
    });

    let completeCb: ((sid: string, msg: any) => void) | null = null;
    const makeProvider = (calls: string[]): TransportProvider => ({
      id: 'mock-cron-rt',
      connectionMode: 'local-sdk',
      capabilities: {
        streaming: true,
        multiTurn: true,
        resume: true,
        approval: false,
        slashCommands: false,
        thinking: false,
        images: false,
        toolCalls: true,
        contextUsage: false,
      },
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue('ps-rt-cron'),
      endSession: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(async (_sid: string, payload: unknown) => {
        calls.push(typeof payload === 'string' ? payload : JSON.stringify(payload));
      }),
      cancel: vi.fn().mockResolvedValue(undefined),
      respondApproval: vi.fn().mockResolvedValue(undefined),
      onDelta: () => () => undefined,
      onComplete: (cb) => { completeCb = cb; return () => { completeCb = null; }; },
      onError: () => () => undefined,
      onApprovalRequest: () => () => undefined,
      onStatus: () => () => undefined,
      onUsage: () => () => undefined,
      onToolCall: () => () => undefined,
    } as unknown as TransportProvider);

    const cronProjection = (execId: string) => ({
      scheduleId: 'job-rt',
      name: 'RT Cron',
      executionId: execId,
      completionPolicy: CRON_COMPLETION_POLICY.RECURRING,
      taskBody: `task ${execId}`,
      contractId: CRON_CONTROL_CONTRACT.contractId,
      contractVersion: CRON_CONTROL_CONTRACT.version,
      constraints: CRON_CONTROL_CONTRACT.constraints,
      status: 'dispatched' as const,
    });

    const rt1Calls: string[] = [];
    const rt1 = new TransportSessionRuntime(makeProvider(rt1Calls), 'deck_proj_rt_cron');
    await rt1.initialize({ sessionKey: 'deck_proj_rt_cron' } as never);
    try {
      expect(rt1.send('active turn', 'turn-active')).toBe('sent');
      const id1 = buildCronCommandId('job-rt', 'e1', 1);
      const id2 = buildCronCommandId('job-rt', 'e2', 1);
      expect(rt1.send('cron run 1', id1, undefined, undefined, {
        timelineCommitted: true,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        nonEvictable: true,
        noExpiry: true,
        commandId: id1,
        cronRun: cronProjection('e1'),
      })).toBe('queued');
      expect(rt1.send('cron run 2', id2, undefined, undefined, {
        timelineCommitted: true,
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        nonEvictable: true,
        noExpiry: true,
        commandId: id2,
        cronRun: cronProjection('e2'),
      })).toBe('queued');

      // Superseded event emitted for id1; ZERO user.message cards emitted while queued!
      expect(emitted.some((ev) => ev.type === 'transport.queue.failure' && ev.payload.clientMessageId === id1 && ev.payload.dropReason === 'superseded')).toBe(true);
      expect(emitted.filter((ev) => ev.type === 'user.message')).toHaveLength(0);

      // Simulate daemon crash/restart: construct a fresh runtime over the same SQLite DB
      // (without calling rt1.kill(), which explicitly clears the queue).
      const rt2Calls: string[] = [];
      const rt2 = new TransportSessionRuntime(makeProvider(rt2Calls), 'deck_proj_rt_cron');
      await rt2.initialize({ sessionKey: 'deck_proj_rt_cron' } as never);
      expect(rt2.rehydratePendingFromStore()).toBe(1);
      expect(rt2.pendingEntries.map((e) => e.clientMessageId)).toEqual([id2]);
      expect(rt2Calls).toEqual([]);
      // Trigger idle drain on the restarted runtime
      rt2.setStatus?.('idle');
      await new Promise((r) => setTimeout(r, 20));
      completeCb?.('ps-rt-cron', { id: 'm1', role: 'assistant', text: 'done', timestamp: Date.now() });
      await new Promise((r) => setTimeout(r, 20));
      expect(rt2Calls).toHaveLength(1);
      expect(rt2Calls[0]).toContain('cron run 2');
      expect(rt2Calls[0]).not.toContain('cron run 1');

      const cronCards = emitted.filter((ev) => ev.type === 'user.message' && (ev.payload.cronRun as any)?.executionId === 'e2');
      expect(cronCards).toHaveLength(1);
      await rt2.kill().catch(() => {});
    } finally {
      unsub();
    }
  });
});
