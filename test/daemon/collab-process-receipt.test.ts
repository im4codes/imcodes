import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { sendKeysDelayedEnterMock } = vi.hoisted(() => ({
  sendKeysDelayedEnterMock: vi.fn(async () => {}),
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
import { flushStore, removeSession, upsertSession } from '../../src/store/session-store.js';
import type { CollabDeliverPayload } from '../../shared/cross-server-collab.js';

describe('cross-server collab durable local receipt on process sessions', () => {
  const tempDirs: string[] = [];
  const createdSessions: string[] = [];
  const originalImcodesHome = process.env.IMCODES_HOME;

  afterEach(() => {
    sendKeysDelayedEnterMock.mockReset();
    sendKeysDelayedEnterMock.mockImplementation(async () => {});
    resetCollabInboundStateForTests();
    clearAllResend();
    for (const s of createdSessions.splice(0)) {
      removeSession(s);
    }
    if (originalImcodesHome === undefined) {
      delete process.env.IMCODES_HOME;
    } else {
      process.env.IMCODES_HOME = originalImcodesHome;
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it('commits durable SQLite seen receipt synchronously on PTY write and avoids double-typing if process restarts before ACK', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'imcodes-collab-proc-'));
    tempDirs.push(tempHome);
    process.env.IMCODES_HOME = tempHome;
    const dbPath = join(tempHome, 'collab-inbound.sqlite');

    const sessionName = `deck_proc_test_${Date.now()}`;
    createdSessions.push(sessionName);
    const session = {
      name: sessionName,
      projectName: 'codedeck',
      role: 'brain' as const,
      agentType: 'claude-code' as const,
      runtimeType: 'process' as const,
      state: 'idle' as const,
      projectDir: tempHome,
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    upsertSession(session);
    await flushStore();

    const payload: CollabDeliverPayload = {
      messageId: 'msg-proc-1',
      correlationId: 'corr-proc-1',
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

    // Counterexample 1: terminal write fails before onTyped -> seenStore stays uncommitted and ACK is never sent:
    sendKeysDelayedEnterMock.mockRejectedValueOnce(new Error('tmux pane died before typing'));
    const store1 = new SqliteCollabSeenStore(dbPath);
    const acksBeforeRestart: string[] = [];
    await expect(deliverInboundCollabPayload(payload, {
      seenStore: store1,
      sendWsAck: (id) => {
        acksBeforeRestart.push(id);
        return true;
      },
    })).rejects.toThrow('tmux pane died before typing');
    expect(store1.has(payload.messageId)).toBe(false);
    expect(acksBeforeRestart).toHaveLength(0);
    store1.close();

    // Counterexample 2: terminal write succeeds, committing SQLite seen receipt inside synchronous onTyped(),
    // while ACK delivery fails transiently (simulating crash/disconnect right after PTY write and before server ACK):
    let wroteCount = 0;
    let seenAtMomentAfterTyped = false;
    const store2 = new SqliteCollabSeenStore(dbPath);
    sendKeysDelayedEnterMock.mockImplementationOnce(async () => {
      wroteCount += 1;
    });
    const postWriteOutcome = await deliverInboundCollabPayload(payload, {
      seenStore: store2,
      sendWsAck: () => false,
      sendHttpAck: async () => {
        seenAtMomentAfterTyped = store2.has(payload.messageId);
        throw new Error('HTTP ACK timeout after PTY write');
      },
    });
    // emitAck swallows HTTP ACK errors gracefully while preserving the durable local receipt:
    expect(postWriteOutcome).toBe('delivered');
    expect(wroteCount).toBe(1);
    expect(seenAtMomentAfterTyped).toBe(true);
    expect(store2.has(payload.messageId)).toBe(true);
    store2.close();

    // Reopen fresh SqliteCollabSeenStore (simulating daemon restart replaying pending server message):
    const storeRestarted = new SqliteCollabSeenStore(dbPath);
    const acksOnReplay: string[] = [];
    const replayOutcome = await deliverInboundCollabPayload(payload, {
      seenStore: storeRestarted,
      sendWsAck: (id) => {
        acksOnReplay.push(id);
        return true;
      },
    });
    expect(replayOutcome).toBe('deduplicated');
    expect(wroteCount).toBe(1);
    expect(sendKeysDelayedEnterMock).toHaveBeenCalledTimes(2); // 1 failed write + 1 successful write; ZERO replay write
    expect(acksOnReplay).toEqual(['msg-proc-1']);
    storeRestarted.close();
  });
});
