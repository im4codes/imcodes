import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { sendKeysDelayedEnterMock } = vi.hoisted(() => ({
  sendKeysDelayedEnterMock: vi.fn(async (_session: string, _text: string, opts?: { onBeforeFirstByte?: () => void }) => {
    opts?.onBeforeFirstByte?.();
  }),
}));

vi.mock('../../src/agent/tmux.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/tmux.js')>();
  return {
    ...actual,
    sendKeysDelayedEnter: sendKeysDelayedEnterMock,
  };
});

import {
  SqliteCollabSeenStore,
  deliverInboundCollabPayload,
  resetCollabInboundStateForTests,
} from '../../src/daemon/collab-inbound.js';
import { clearAllResend } from '../../src/daemon/transport-resend-queue.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';
import { timelineStore } from '../../src/daemon/timeline-store.js';
import { flushStore, removeSession, upsertSession } from '../../src/store/session-store.js';
import { deterministicSendMessageId } from '../../shared/send-message-id.js';
import type { CollabDeliverPayload } from '../../shared/cross-server-collab.js';

describe('cross-server collab Option A durable claim on process sessions', () => {
  const tempDirs: string[] = [];
  const createdSessions: string[] = [];
  const originalImcodesHome = process.env.IMCODES_HOME;

  afterEach(async () => {
    sendKeysDelayedEnterMock.mockReset();
    sendKeysDelayedEnterMock.mockImplementation(async (_session: string, _text: string, opts?: { onBeforeFirstByte?: () => void }) => {
      opts?.onBeforeFirstByte?.();
    });
    resetCollabInboundStateForTests();
    clearAllResend();
    for (const s of createdSessions.splice(0)) {
      removeSession(s);
    }
    await timelineStore.flushAll(5_000);
    await flushStore();
    if (originalImcodesHome === undefined) {
      delete process.env.IMCODES_HOME;
    } else {
      process.env.IMCODES_HOME = originalImcodesHome;
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    vi.restoreAllMocks();
  });

  it('commits durable SQLite claim before PTY bytes, rolls back only pre-write errors, forwards commandId, and blocks replay after first PTY byte', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'imcodes-collab-proc-'));
    tempDirs.push(tempHome);
    process.env.IMCODES_HOME = tempHome;
    const dbPath = join(tempHome, 'collab-inbound.sqlite');

    const sessionName = `deck_proc_test_${Date.now()}`;
    createdSessions.push(sessionName);
    upsertSession({
      name: sessionName,
      projectName: 'codedeck',
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'process',
      state: 'idle',
      projectDir: tempHome,
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await flushStore();

    const payload: CollabDeliverPayload = {
      messageId: 'msg-proc-opt-a',
      correlationId: 'corr-proc-opt-a',
      replyToMessageId: null,
      fromServerId: 'srv-src',
      fromServerName: 'src',
      fromSession: 'deck_src_brain',
      fromProject: 'codedeck',
      toServerId: 'srv-tgt',
      toSession: sessionName,
      toProject: 'codedeck',
      body: 'Execute durable PTY command',
      createdAt: 1_000,
      expiresAt: Date.now() + 60_000,
    };

    const capturedTimelineEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubTimeline = timelineEmitter.on((ev) => {
      if (ev.sessionId === sessionName && ev.type === 'user.message') {
        capturedTimelineEvents.push({ type: ev.type, payload: ev.payload });
      }
    });

    // Counterexample 1: SQLite claim throws BEFORE PTY write -> 0 PTY writes, uncommitted, no ACK:
    const stores = new Set<SqliteCollabSeenStore>();
    try {
      const storeFailClaim = new SqliteCollabSeenStore(dbPath);
      stores.add(storeFailClaim);
      const markSpyFail = vi.spyOn(storeFailClaim, 'markSeen').mockImplementationOnce(() => {
        throw new Error('SQLITE_READONLY before typing');
      });
      const acks1: string[] = [];
      await expect(deliverInboundCollabPayload(payload, {
        seenStore: storeFailClaim,
        sendWsAck: (id) => { acks1.push(id); return true; },
      })).rejects.toThrow('SQLITE_READONLY before typing');
      expect(sendKeysDelayedEnterMock).toHaveBeenCalledTimes(0);
      expect(acks1).toHaveLength(0);
      markSpyFail.mockRestore();
      storeFailClaim.close();
      stores.delete(storeFailClaim);

      // Counterexample 2: Proven pre-write failure (before onBeforeFirstByte) -> claim rolls back, no ACK, can retry cleanly:
      const storePreWriteErr = new SqliteCollabSeenStore(dbPath);
      stores.add(storePreWriteErr);
      sendKeysDelayedEnterMock.mockImplementationOnce(async () => {
        throw new Error('pre-write error before any PTY bytes');
      });
      const acks2: string[] = [];
      await expect(deliverInboundCollabPayload(payload, {
        seenStore: storePreWriteErr,
        sendWsAck: (id) => { acks2.push(id); return true; },
      })).rejects.toThrow('pre-write error before any PTY bytes');
      expect(storePreWriteErr.has(payload.messageId)).toBe(false);
      expect(acks2).toHaveLength(0);
      storePreWriteErr.close();
      stores.delete(storePreWriteErr);

      // Counterexample 3: PTY bytes start (onBeforeFirstByte called), then throws / crashes BEFORE server ACK!
      // Per Option A at-most-once semantics, claim is ALREADY committed in SQLite, so restart replay NEVER double-types:
      const storeCrashMidWrite = new SqliteCollabSeenStore(dbPath);
      stores.add(storeCrashMidWrite);
      sendKeysDelayedEnterMock.mockImplementationOnce(async (_s, _t, opts) => {
        opts?.onBeforeFirstByte?.();
        throw new Error('process crashed after typing began');
      });
      const acks3: string[] = [];
      const postFirstByteOutcome = await deliverInboundCollabPayload(payload, {
        seenStore: storeCrashMidWrite,
        sendWsAck: (id) => { acks3.push(id); return true; },
      });
      expect(postFirstByteOutcome).toBe('delivered');
      expect(storeCrashMidWrite.has(payload.messageId)).toBe(true);
      expect(acks3).toEqual(['msg-proc-opt-a']);
      storeCrashMidWrite.close();
      stores.delete(storeCrashMidWrite);

      // Forwarded commandId arrived in user.message timeline event:
    expect(capturedTimelineEvents.some(
      (e) => e.payload.commandId === deterministicSendMessageId(`collab:${payload.messageId}`),
    )).toBe(true);

      // Simulated daemon restart opening fresh SqliteCollabSeenStore: replay returns 'deduplicated' without re-typing:
      const storeRestarted = new SqliteCollabSeenStore(dbPath);
      stores.add(storeRestarted);
      const acksReplay: string[] = [];
      const replayOutcome = await deliverInboundCollabPayload(payload, {
        seenStore: storeRestarted,
        sendWsAck: (id) => { acksReplay.push(id); return true; },
      });
      expect(replayOutcome).toBe('deduplicated');
      expect(sendKeysDelayedEnterMock).toHaveBeenCalledTimes(2); // 1 pre-write error + 1 started write; 0 replay writes
      expect(acksReplay).toEqual(['msg-proc-opt-a']);
    } finally {
      unsubTimeline();
      for (const store of stores) store.close();
    }
  });
});
