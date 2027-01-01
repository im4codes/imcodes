import { beforeEach, describe, expect, it } from 'vitest';
import { getSession, listSessions, removeSession, upsertSession } from '../../src/store/session-store.js';
import { wireTransportSessionInfo } from '../../src/agent/session-manager.js';
import { buildSubSessionSyncPayload } from '../../src/daemon/subsession-sync.js';

describe('quotaPruned provenance on runtime sessionInfo writes and cold sync', () => {
  const sessionName = 'deck_sub_qprov_rt';

  beforeEach(() => {
    for (const s of listSessions()) removeSession(s.name);
  });

  it('keeps quotaPruned when quotaMeta is omitted, clears it on complete live quotaMeta, and sets it on partial expiry', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const active5h = nowSec + 3 * 3600;
    const active7d = nowSec + 5 * 86_400;
    const expired5h = nowSec - 120;
    const prunedMeta = {
      secondary: { usedPercent: 28, windowDurationMins: 10_080, resetsAt: active7d },
    };

    upsertSession({
      name: sessionName,
      projectName: 'demo',
      role: 'w1',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: 'prov-qprov',
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      quotaLabel: '7d 28% 5d00h',
      quotaMeta: prunedMeta,
      quotaPruned: true,
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const stored = getSession(sessionName)!;
    const runtime = {
      providerSessionId: 'prov-qprov',
      recipientIdentity: { sessionInstanceId: stored.sessionInstanceId, runtimeEpoch: stored.runtimeEpoch },
      onSessionInfoChange: undefined as ((info: Record<string, unknown>) => void) | undefined,
    };
    wireTransportSessionInfo(runtime as never, sessionName, 'codex-sdk');

    // 1. Omitted quotaMeta preserves both quotaMeta and quotaPruned: true.
    runtime.onSessionInfoChange?.({ model: 'gpt-6.2-sol' });
    expect(getSession(sessionName)?.quotaMeta).toEqual(prunedMeta);
    expect(getSession(sessionName)?.quotaPruned).toBe(true);

    // 2. Cold sync on the pruned record retains quotaPruned: true.
    const coldBefore = await buildSubSessionSyncPayload('qprov_rt');
    expect((coldBefore as Record<string, unknown>)?.quotaPruned).toBe(true);

    // 3. Complete live quotaMeta (even matching the existing single window) clears quotaPruned.
    runtime.onSessionInfoChange?.({
      quotaLabel: '5h 12% 3h00m · 7d 28% 5d00h',
      quotaMeta: {
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: active5h },
        secondary: { usedPercent: 28, windowDurationMins: 10_080, resetsAt: active7d },
      },
    });
    expect(getSession(sessionName)?.quotaPruned).toBeUndefined();

    // 4. Partially expired live quotaMeta sets quotaPruned: true again.
    runtime.onSessionInfoChange?.({
      quotaLabel: '5h 80% 0m · 7d 28% 5d00h',
      quotaMeta: {
        primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: expired5h },
        secondary: { usedPercent: 28, windowDurationMins: 10_080, resetsAt: active7d },
      },
    });
    expect(getSession(sessionName)?.quotaPruned).toBe(true);

    // 5. Same-value complete live replacement clears quotaPruned even without window percent change.
    runtime.onSessionInfoChange?.({
      quotaLabel: '7d 28% 5d00h',
      quotaMeta: prunedMeta,
    });
    expect(getSession(sessionName)?.quotaPruned).toBeUndefined();
  });
});
