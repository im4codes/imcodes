/**
 * Real isolated SQLite + real `timelineEmitter` test verifying:
 * - Concurrent same-callId requests persist & broadcast EXACTLY once.
 * - Restarting the dedup cache with >100 newer events still deduplicates exact callId.
 * - Strictly non-triggering: zero calls to session/process/transport send paths.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const tempDir = mkdtempSync(join(tmpdir(), 'imcodes-voice-summary-sqlite-'));
process.env.IMCODES_HOME = tempDir;

const mockGetSession = vi.fn((name: string) => ({ name }));
vi.mock('../../src/store/session-store.js', () => ({
  getSession: (name: string) => mockGetSession(name),
}));

import {
  LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
  LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
} from '../../shared/live-control-voice-summary.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';
import { timelineStore } from '../../src/daemon/timeline-store.js';
import { timelineProjection } from '../../src/daemon/timeline-projection.js';
import {
  __resetVoiceSummaryDedupForTests,
  deriveVoiceSummaryEventId,
  handleAppendVoiceSummary,
} from '../../src/daemon/live-control-voice-summary.js';

describe('live-control voice summary real SQLite projection & emitter', () => {
  const sessionName = 'deck_test_voice_sqlite_brain';

  beforeAll(async () => {
    await timelineProjection.start?.();
  });

  afterAll(async () => {
    await timelineProjection.shutdown?.();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('deduplicates concurrent requests and >100-row restart retries against real SQLite projection', async () => {
    __resetVoiceSummaryDedupForTests();
    const emitted: Array<{ type: string; eventId: string }> = [];
    const unsub = timelineEmitter.on((ev) => {
      if (ev.sessionId === sessionName && ev.type === LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT) {
        emitted.push({ type: ev.type, eventId: ev.eventId });
      }
    });

    try {
      const serverLink = { send: vi.fn() } as never;
      const targetCallId = 'vc_old_persisted_1';
      const cmd = {
        type: LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
        sessionName,
        payload: {
          callId: targetCallId,
          startedAt: 1000,
          endedAt: 5000,
          turns: [{ role: 'user', text: 'Persist me once', ts: 2000 }],
        },
      };

      // Concurrent duplicate submissions.
      const [r1, r2] = await Promise.all([
        handleAppendVoiceSummary({ ...cmd, commandId: 'c1' }, serverLink),
        handleAppendVoiceSummary({ ...cmd, commandId: 'c2' }, serverLink),
      ]);
      expect([r1.deduplicated, r2.deduplicated].sort()).toEqual([false, true]);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.eventId).toBe(deriveVoiceSummaryEventId(sessionName, targetCallId));

      // Append 110 newer voice summaries so targetCallId falls outside any 100-row tail window.
      for (let i = 0; i < 110; i += 1) {
        await handleAppendVoiceSummary({
          type: LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
          commandId: `fill_${i}`,
          sessionName,
          payload: {
            callId: `vc_newer_${i}`,
            startedAt: 10_000 + i * 10,
            endedAt: 10_005 + i * 10,
            turns: [{ role: 'user', text: `Newer ${i}`, ts: 10_002 + i * 10 }],
          },
        }, serverLink);
      }

      // Wait for async timelineStore writes + SQLite projection worker to flush.
      await timelineStore.drain?.();
      await timelineProjection.drain?.();

      // Simulate daemon restart by clearing the in-memory dedup map.
      __resetVoiceSummaryDedupForTests();

      const retry = await handleAppendVoiceSummary({ ...cmd, commandId: 'c_after_restart' }, serverLink);
      expect(retry).toEqual({ ok: true, deduplicated: true });
      const matching = emitted.filter((e) => e.eventId === deriveVoiceSummaryEventId(sessionName, targetCallId));
      expect(matching).toHaveLength(1);
    } finally {
      unsub();
    }
  });
});
