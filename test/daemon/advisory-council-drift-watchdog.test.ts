import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
  ADVISORY_COUNCIL_L1_SOURCE,
  ADVISORY_DRIFT_CLASSES,
  ADVISORY_DRIFT_DEFAULTS,
  ADVISORY_DRIFT_SILENT_OK,
  ADVISORY_DRIFT_TRIGGERS,
} from '../../shared/advisory-council-drift.js';
import { ADVISORY_COMMITMENT_DEFAULTS } from '../../shared/advisory-council-commitments.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import {
  AdvisoryCouncilDriftWatchdog,
  __resetAdvisoryCouncilDriftWatchdogForTests,
  selectLightweightDriftAdvisor,
  type DriftWatchdogStateStore,
} from '../../src/daemon/advisory-council-drift-watchdog.js';
import type { AdvisoryDriftWatchdogState } from '../../shared/advisory-council-drift.js';

function makeBrain(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name: 'deck_app_brain',
    projectName: 'app',
    role: 'brain',
    agentType: 'claude-code-sdk',
    requestedModel: 'claude-opus-4-6',
    state: 'idle',
    projectDir: '/repo',
    createdAt: 1000,
    updatedAt: 1000,
    transportConfig: {
      advisoryCouncil: {
        templateId: 'lightweight_1',
        slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', sessionName: 'deck_sub_adv1' }],
        driftWatchdogMode: 'auto',
        updatedAt: 1000,
      },
    },
    ...overrides,
  } as SessionRecord;
}

function makeAdvisor(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name: 'deck_sub_adv1',
    projectName: 'app',
    role: 'w1',
    parentSession: 'deck_app_brain',
    agentType: 'codex-sdk',
    requestedModel: 'gpt-5-mini',
    state: 'idle',
    projectDir: '/repo',
    createdAt: 1000,
    updatedAt: 1000,
    transportConfig: {
      pinned: true,
      advisor: {
        slotId: 'slot_1',
        roleKey: 'devils_advocate',
        roleLabel: 'Risk Challenger',
        parentBrainSession: 'deck_app_brain',
      },
    },
    ...overrides,
  } as SessionRecord;
}

function makeMemoryStateStore(): DriftWatchdogStateStore {
  const map = new Map<string, AdvisoryDriftWatchdogState>();
  return {
    get: (k) => (map.has(k) ? { ...map.get(k)! } : null),
    set: (k, v) => { map.set(k, { ...v }); },
    delete: (k) => { map.delete(k); },
  };
}

describe('AdvisoryCouncilDriftWatchdog', () => {
  afterEach(() => {
    __resetAdvisoryCouncilDriftWatchdogForTests();
  });

  it('selects a heterogeneous lightweight idle advisor and never selects Brain itself', () => {
    const brain = makeBrain();
    const sameVendorHeavy = makeAdvisor({
      name: 'deck_sub_same_heavy',
      agentType: 'claude-code-sdk',
      requestedModel: 'claude-opus-4-6',
    });
    const crossVendorHeavy = makeAdvisor({
      name: 'deck_sub_cross_heavy',
      agentType: 'codex-sdk',
      requestedModel: 'gpt-5-pro',
    });
    const crossVendorLight = makeAdvisor({
      name: 'deck_sub_cross_light',
      agentType: 'codex-sdk',
      requestedModel: 'gpt-5-mini',
    });
    const crossVendorBusy = makeAdvisor({
      name: 'deck_sub_cross_busy',
      agentType: 'agy-sdk',
      requestedModel: 'gemini-flash-lite',
      state: 'running',
    });

    const picked = selectLightweightDriftAdvisor(brain, [
      brain,
      sameVendorHeavy,
      crossVendorHeavy,
      crossVendorLight,
      crossVendorBusy,
    ]);
    expect(picked?.name).toBe('deck_sub_cross_light');
  });

  it('enforces tri-state default source, 15-min human suppression, monotonic cursor, 30-min + 6-turn cooldown, and council_l1 anti-self-trigger', async () => {
    let now = 10_000_000;
    let orgBound = false;
    let brain = makeBrain();
    const advisor = makeAdvisor();
    let seq = 10;
    const stateStore = makeMemoryStateStore();
    const dispatchToAdvisor = vi.fn(async () => ADVISORY_DRIFT_SILENT_OK);
    const emitTimeline = vi.fn();
    const broadcastAlert = vi.fn();
    const notifyBrain = vi.fn();

    const watchdog = new AdvisoryCouncilDriftWatchdog({
      getSession: (name) => (name === brain.name ? brain : undefined),
      listSessions: () => [brain, advisor],
      stateStore,
      isOrgBound: () => orgBound,
      getLatestEventSeq: async () => seq,
      readDigestContext: async () => ({
        summary: 'Working on migration safety',
        activeRules: 'Never push directly',
        recentTurns: [{ role: 'user', text: 'Check lock ordering', ts: now - 1000 }],
      }),
      dispatchToAdvisor,
      emitTimeline,
      broadcastAlert,
      notifyBrain,
      now: () => now,
      generateAlertId: () => 'adrift_test_1',
    });

    // Personal project default auto -> OFF.
    expect(await watchdog.onCompaction(brain.name)).toEqual({ triggered: false, reason: 'disabled' });
    expect(dispatchToAdvisor).not.toHaveBeenCalled();

    // Org-bound default auto -> ON.
    orgBound = true;
    // Human message 5 min ago suppresses trigger.
    watchdog.recordHumanMessage(brain.name, { now });
    now += 5 * 60 * 1000;
    expect(await watchdog.onCompaction(brain.name)).toEqual({ triggered: false, reason: 'human_active' });

    // After 16 min with only 1 turn -> min_turns_not_met.
    now += 11 * 60 * 1000;
    expect(await watchdog.onCompaction(brain.name)).toEqual({ triggered: false, reason: 'min_turns_not_met' });

    // council_l1 tagged messages/turns MUST NOT increment turn count or update human activity.
    for (let i = 0; i < 10; i += 1) {
      watchdog.recordHumanMessage(brain.name, { source: ADVISORY_COUNCIL_L1_SOURCE, now });
      watchdog.recordSubstantiveTurn(brain.name, { source: ADVISORY_COUNCIL_L1_SOURCE });
    }
    expect(watchdog.getStateSnapshot(brain.name).nonL1TurnsSinceLastAudit).toBe(1);
    expect(await watchdog.onCompaction(brain.name)).toEqual({ triggered: false, reason: 'min_turns_not_met' });

    // Add 5 real substantive turns (total 6) -> SILENT_OK runs silently with ZERO UI/timeline/messages.
    for (let i = 0; i < 5; i += 1) {
      watchdog.recordSubstantiveTurn(brain.name);
    }
    const okRes = await watchdog.onCompaction(brain.name);
    expect(okRes.triggered).toBe(true);
    expect(okRes.verdict).toBe('silent_ok');
    expect(okRes.digestBytes).toBeLessThanOrEqual(ADVISORY_DRIFT_DEFAULTS.maxInputBytes);
    expect(dispatchToAdvisor).toHaveBeenCalledTimes(1);
    expect(dispatchToAdvisor).toHaveBeenCalledWith(
      advisor,
      expect.any(String),
      expect.objectContaining({ source: ADVISORY_COUNCIL_L1_SOURCE, trigger: 'compaction' }),
    );
    expect(emitTimeline).not.toHaveBeenCalled();
    expect(broadcastAlert).not.toHaveBeenCalled();
    expect(notifyBrain).not.toHaveBeenCalled();

    // Cursor not advanced blocks re-check even after cooldown & turns.
    now += 40 * 60 * 1000;
    for (let i = 0; i < 6; i += 1) watchdog.recordSubstantiveTurn(brain.name);
    expect(await watchdog.onMilestone(brain.name)).toEqual({ triggered: false, reason: 'cursor_not_advanced' });

    // Advance cursor, check 30-min cooldown enforced.
    seq = 20;
    now -= 20 * 60 * 1000; // only 20 min since last audit
    expect(await watchdog.onMilestone(brain.name)).toEqual({ triggered: false, reason: 'cooldown_active' });

    // Explicit OFF stays OFF even when org-bound.
    brain = makeBrain({
      transportConfig: {
        advisoryCouncil: { templateId: 'lightweight_1', slots: [], driftWatchdogMode: 'off', updatedAt: now },
      },
    });
    now += 20 * 60 * 1000;
    expect(await watchdog.onMilestone(brain.name)).toEqual({ triggered: false, reason: 'disabled' });
  });

  it('bypasses 6-turn minimum on >=3 consecutive retries, enforces 1 pending alert cap, and clears on ack', async () => {
    let now = 50_000_000;
    const brain = makeBrain({
      transportConfig: {
        advisoryCouncil: {
          templateId: 'lightweight_1',
          slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', sessionName: 'deck_sub_adv1' }],
          driftWatchdogMode: 'on',
          updatedAt: 1000,
        },
      },
    });
    const advisor = makeAdvisor();
    let seq = 5;
    let alertCounter = 0;
    const stateStore = makeMemoryStateStore();
    const dispatchToAdvisor = vi.fn(async () => JSON.stringify({
      driftClass: 'retry_loop',
      summary: 'Repeated build command failed 3 times without changing inputs.',
    }));
    const emitTimeline = vi.fn();
    const broadcastAlert = vi.fn();
    const notifyBrain = vi.fn();

    const watchdog = new AdvisoryCouncilDriftWatchdog({
      getSession: (name) => (name === brain.name ? brain : undefined),
      listSessions: () => [brain, advisor],
      stateStore,
      isOrgBound: () => false,
      getLatestEventSeq: async () => seq,
      readDigestContext: async () => ({ summary: '', activeRules: '', recentTurns: [] }),
      dispatchToAdvisor,
      emitTimeline,
      broadcastAlert,
      notifyBrain,
      now: () => now,
      generateAlertId: () => `adrift_${++alertCounter}`,
    });

    // Failures 1 & 2 do NOT trigger.
    expect(await watchdog.onTurnFailure(brain.name)).toBeNull();
    expect(await watchdog.onTurnFailure(brain.name)).toBeNull();
    // council_l1 failure is ignored.
    expect(await watchdog.onTurnFailure(brain.name, { source: ADVISORY_COUNCIL_L1_SOURCE })).toBeNull();
    expect(dispatchToAdvisor).not.toHaveBeenCalled();

    // Failure 3 triggers even with 0 non-L1 turns!
    const res = await watchdog.onTurnFailure(brain.name);
    expect(res?.triggered).toBe(true);
    expect(res?.verdict).toBe('alert');
    expect(res?.alert?.alertId).toBe('adrift_1');
    expect(emitTimeline).toHaveBeenCalledWith(
      brain.name,
      ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
      expect.objectContaining({
        alert: expect.objectContaining({ alertId: 'adrift_1', driftClass: 'retry_loop', acknowledged: false }),
        displayOnly: true,
        memoryExcluded: true,
      }),
      expect.objectContaining({ source: ADVISORY_COUNCIL_L1_SOURCE, eventId: 'advisory-drift:adrift_1' }),
    );
    expect(notifyBrain).toHaveBeenCalledWith(
      brain.name,
      expect.stringContaining('retry_loop'),
      expect.objectContaining({ alertId: 'adrift_1' }),
      { source: ADVISORY_COUNCIL_L1_SOURCE },
    );

    // While adrift_1 is unacknowledged, a second qualified trigger is blocked by the 1-alert cap.
    now += 60 * 60 * 1000;
    seq = 15;
    for (let i = 0; i < 6; i += 1) watchdog.recordSubstantiveTurn(brain.name);
    expect(await watchdog.onMilestone(brain.name)).toEqual({ triggered: false, reason: 'pending_alert_exists' });
    expect(dispatchToAdvisor).toHaveBeenCalledTimes(1);

    // Acknowledge clears pending slot and re-emits updated timeline pill in place.
    const ack = watchdog.acknowledgeAlert(brain.name, 'adrift_1', now + 1000);
    expect(ack.ok).toBe(true);
    if (ack.ok) expect(ack.alert.acknowledged).toBe(true);
    expect(emitTimeline).toHaveBeenLastCalledWith(
      brain.name,
      ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT,
      expect.objectContaining({
        alert: expect.objectContaining({ alertId: 'adrift_1', acknowledged: true }),
      }),
      expect.objectContaining({ eventId: 'advisory-drift:adrift_1' }),
    );

    // Next qualified drift can now emit adrift_2.
    const res2 = await watchdog.onMilestone(brain.name);
    expect(res2.triggered).toBe(true);
    expect(res2.alert?.alertId).toBe('adrift_2');
  });

  it('enforces single-flight lock per main session and sets cooldown on dispatch failure', async () => {
    let resolveDispatch!: (value: string) => void;
    const now = 90_000_000;
    const brain = makeBrain({
      transportConfig: {
        advisoryCouncil: {
          templateId: 'lightweight_1',
          slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', sessionName: 'deck_sub_adv1' }],
          driftWatchdogMode: 'on',
          updatedAt: 1000,
        },
      },
    });
    const advisor = makeAdvisor();
    const stateStore = makeMemoryStateStore();
    const dispatchToAdvisor = vi.fn(() => new Promise<string>((resolve) => { resolveDispatch = resolve; }));

    const watchdog = new AdvisoryCouncilDriftWatchdog({
      getSession: (name) => (name === brain.name ? brain : undefined),
      listSessions: () => [brain, advisor],
      stateStore,
      getLatestEventSeq: async () => 50,
      readDigestContext: async () => ({ summary: 's', activeRules: '', recentTurns: [] }),
      dispatchToAdvisor,
      emitTimeline: vi.fn(),
      broadcastAlert: vi.fn(),
      now: () => now,
    });

    for (let i = 0; i < 6; i += 1) watchdog.recordSubstantiveTurn(brain.name);
    const firstPromise = watchdog.onCompaction(brain.name);
    await new Promise((r) => setTimeout(r, 10));
    const second = await watchdog.onMilestone(brain.name);
    expect(second).toEqual({ triggered: false, reason: 'in_flight' });

    resolveDispatch(ADVISORY_DRIFT_SILENT_OK);
    const first = await firstPromise;
    expect(first.verdict).toBe('silent_ok');

    // Dispatch error sets cooldown without emitting any alert.
    const failing = new AdvisoryCouncilDriftWatchdog({
      getSession: (name) => (name === brain.name ? brain : undefined),
      listSessions: () => [brain, advisor],
      stateStore: makeMemoryStateStore(),
      getLatestEventSeq: async () => 60,
      readDigestContext: async () => ({ summary: 's', activeRules: '', recentTurns: [] }),
      dispatchToAdvisor: async () => { throw new Error('boom'); },
      emitTimeline: vi.fn(),
      broadcastAlert: vi.fn(),
      now: () => now,
    });
    for (let i = 0; i < 6; i += 1) failing.recordSubstantiveTurn(brain.name);
    expect(await failing.onCompaction(brain.name)).toEqual({ triggered: false, reason: 'dispatch_failed' });
    expect(await failing.onCompaction(brain.name)).toEqual({ triggered: false, reason: 'cooldown_active' });
  });

  it('uses production default advisor dispatch and Brain notify over mocked session-dispatch transport for SILENT_OK and real alerts', async () => {
    const dispatchMod = await import('../../src/daemon/session-dispatch.js');
    const captureMod = await import('../../src/daemon/advisory-council-drift-capture.js');
    const sent: Array<{ target: string; message: string; originSource?: string; messageId: string }> = [];
    let advisorReply = ADVISORY_DRIFT_SILENT_OK;
    const spy = vi.spyOn(dispatchMod, 'dispatchSessionMessage').mockImplementation(async (target, message, options) => {
      sent.push({ target: target.name, message, originSource: options.originSource, messageId: options.messageId });
      if (target.name === advisor.name) {
        queueMicrotask(() => {
          captureMod.activateSilentDriftAdvisorTurn(advisor.name, options.messageId);
          expect(captureMod.consumeSilentDriftAdvisorTurn(advisor.name, advisorReply)).toBe(true);
        });
      }
      return 'sent';
    });

    const brain = makeBrain({
      transportConfig: {
        advisoryCouncil: {
          templateId: 'lightweight_1',
          slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', sessionName: 'deck_sub_adv1' }],
          driftWatchdogMode: 'on',
          updatedAt: 1000,
        },
      },
    });
    const advisor = makeAdvisor();
    const stateStore = makeMemoryStateStore();
    const emitTimeline = vi.fn();
    const broadcastAlert = vi.fn();
    let now = 100_000_000;

    // Intentionally omit dispatchToAdvisor and notifyBrain to exercise production defaults.
    const watchdog = new AdvisoryCouncilDriftWatchdog({
      getSession: (name) => (name === brain.name ? brain : name === advisor.name ? advisor : undefined),
      listSessions: () => [brain, advisor],
      stateStore,
      readDigestContext: async () => ({ summary: 'Check drift', activeRules: '', recentTurns: [] }),
      emitTimeline,
      broadcastAlert,
      advisorTimeoutMs: 2_000,
      now: () => now,
      generateAlertId: () => 'adrift_prod_1',
    });

    try {
      for (let i = 0; i < 6; i += 1) watchdog.recordSubstantiveTurn(brain.name);
      const okRes = await watchdog.onCompaction(brain.name);
      expect(okRes.triggered).toBe(true);
      expect(okRes.verdict).toBe('silent_ok');
      expect(sent).toHaveLength(1);
      expect(sent[0]).toEqual(expect.objectContaining({ target: advisor.name, originSource: ADVISORY_COUNCIL_L1_SOURCE }));
      expect(emitTimeline).not.toHaveBeenCalled();
      expect(broadcastAlert).not.toHaveBeenCalled();

      // Advance past cooldown and produce a real drift alert -> advisor + Brain notify both tagged council_l1.
      advisorReply = JSON.stringify({ driftClass: 'goal_drift', summary: 'Shifted away from requested scope.' });
      now += 40 * 60 * 1000;
      for (let i = 0; i < 6; i += 1) watchdog.recordSubstantiveTurn(brain.name);
      const alertRes = await watchdog.onMilestone(brain.name);
      expect(alertRes.triggered).toBe(true);
      expect(alertRes.verdict).toBe('alert');
      expect(sent).toHaveLength(3);
      expect(sent[1]).toEqual(expect.objectContaining({ target: advisor.name, originSource: ADVISORY_COUNCIL_L1_SOURCE }));
      expect(sent[2]).toEqual(expect.objectContaining({ target: brain.name, originSource: ADVISORY_COUNCIL_L1_SOURCE }));
      expect(emitTimeline).toHaveBeenCalledTimes(1);
      expect(broadcastAlert).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('persists monotonic cursor across restarts, advances on non-text failures, dedupes failureKey/eventKey, and blocks old eventSeq replay', async () => {
    const brain = makeBrain({
      transportConfig: {
        advisoryCouncil: {
          templateId: 'lightweight_1',
          slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', sessionName: 'deck_sub_adv1' }],
          driftWatchdogMode: 'on',
          updatedAt: 1000,
        },
      },
    });
    const advisor = makeAdvisor();
    const stateStore = makeMemoryStateStore();
    // Simulate persisted pre-restart high-water mark (timeline seq resets to 1 after restart).
    stateStore.set(brain.name, {
      lastAuditedEventSeq: 42,
      currentEventSeq: 42,
      lastAuditedAt: 10_000_000,
      nonL1TurnsSinceLastAudit: 0,
      consecutiveRetryCount: 0,
      lastHumanMessageAt: 0,
      pendingAlertId: null,
      pendingAlertClass: null,
      unresolvedRepeatCount: 0,
      pendingAlertPayload: null,
      recentFailureKeys: [],
      seenEventKeys: [],
    });

    const dispatchToAdvisor = vi.fn(async () => ADVISORY_DRIFT_SILENT_OK);
    const now = 10_000_000 + 40 * 60 * 1000;
    // Fresh instance simulates daemon restart with NO getLatestEventSeq injected.
    const restarted = new AdvisoryCouncilDriftWatchdog({
      getSession: (name) => (name === brain.name ? brain : undefined),
      listSessions: () => [brain, advisor],
      stateStore,
      readDigestContext: async () => ({ summary: '', activeRules: '', recentTurns: [] }),
      dispatchToAdvisor,
      emitTimeline: vi.fn(),
      broadcastAlert: vi.fn(),
      now: () => now,
    });

    // Duplicate failureKey must NOT double-count retries or advance cursor twice.
    expect(await restarted.onTurnFailure(brain.name, { failureKey: 'dispatch:1' })).toBeNull();
    expect(await restarted.onTurnFailure(brain.name, { failureKey: 'dispatch:1' })).toBeNull();
    expect(restarted.getStateSnapshot(brain.name).consecutiveRetryCount).toBe(1);
    expect(await restarted.onTurnFailure(brain.name, { failureKey: 'dispatch:2' })).toBeNull();

    // Third distinct failure with zero new text turns advances cursor past 42 and triggers!
    const retryRes = await restarted.onTurnFailure(brain.name, { failureKey: 'dispatch:3' });
    expect(retryRes?.triggered).toBe(true);
    expect(retryRes?.verdict).toBe('silent_ok');
    expect(restarted.getStateSnapshot(brain.name).lastAuditedEventSeq).toBeGreaterThan(42);

    // Replaying an older explicit eventSeq is rejected.
    const replayRes = await restarted.onMilestone(brain.name, { eventSeq: 10, now: now + 40 * 60 * 1000 });
    expect(replayRes).toEqual({ triggered: false, reason: 'cursor_not_advanced' });

    // Duplicate milestone eventKey is rejected cleanly.
    const firstKey = await restarted.onMilestone(brain.name, { eventKey: 'task-pair:t1:round:1', now: now + 40 * 60 * 1000 });
    expect(firstKey.reason).toBe('min_turns_not_met');
    const dupKey = await restarted.onMilestone(brain.name, { eventKey: 'task-pair:t1:round:1', now: now + 40 * 60 * 1000 });
    expect(dupKey).toEqual({ triggered: false, reason: 'cursor_not_advanced' });

    // council_l1-sourced compaction never self-triggers.
    const l1Compact = await restarted.onCompaction(brain.name, { source: ADVISORY_COUNCIL_L1_SOURCE, now: now + 80 * 60 * 1000 });
    expect(l1Compact).toEqual({ triggered: false, reason: 'self_triggered' });
  });

  it('tracks deferred commitments on personal auto mode, triggers on topic shift (>=4 turns) & idle timer (15m), suppresses SILENT_OK, notifies Brain, and prunes without loops', async () => {
    vi.useFakeTimers();
    try {
      const baseNow = 100_000_000;
      vi.setSystemTime(baseNow);
      const brain = makeBrain(); // personal session (isOrgBound=false), mode='auto'
      const advisor = makeAdvisor();
      const stateStore = makeMemoryStateStore();
      const dispatchToAdvisor = vi.fn(async () =>
        JSON.stringify({
          driftClass: ADVISORY_DRIFT_CLASSES.MISSED_COMMITMENT,
          summary: 'Deferred CI merge was never executed or tracked.',
        }),
      );
      const notifyBrain = vi.fn();
      const emitTimeline = vi.fn();
      const broadcastAlert = vi.fn();

      const watchdog = new AdvisoryCouncilDriftWatchdog({
        getSession: (name) => (name === brain.name ? brain : undefined),
        listSessions: () => [brain, advisor],
        stateStore,
        isOrgBound: () => false,
        readDigestContext: async () => ({ summary: 'Working on release', activeRules: '', recentTurns: [] }),
        listOpenTaskPairs: () => [{ title: 'Follow-up release gate', status: 'paused', dependsOn: ['tsk_up'] }],
        listActiveCrons: () => [{ name: 'CI monitor', schedule: '*/20 * * * *', status: 'active' }],
        dispatchToAdvisor,
        notifyBrain,
        emitTimeline,
        broadcastAlert,
      });

      // Normal turn without commitment: 0 timers, 0 advisor calls, empty pendingCommitments.
      watchdog.recordSubstantiveTurn(brain.name, { assistantText: 'All unit tests passed.' });
      expect(watchdog.hasPendingCommitmentTimer(brain.name)).toBe(false);
      expect(watchdog.getStateSnapshot(brain.name).pendingCommitments).toEqual([]);
      expect(dispatchToAdvisor).not.toHaveBeenCalled();

      // council_l1 turn with commitment phrase: ignored completely.
      watchdog.recordSubstantiveTurn(brain.name, {
        source: ADVISORY_COUNCIL_L1_SOURCE,
        assistantText: 'Later I will merge the release branch.',
      });
      expect(watchdog.hasPendingCommitmentTimer(brain.name)).toBe(false);
      expect(watchdog.getStateSnapshot(brain.name).pendingCommitments).toEqual([]);

      // Real Brain reply with deferred commitment: persisted + single idle timer armed.
      watchdog.recordSubstantiveTurn(brain.name, {
        assistantText: '等 CI 绿了我就合入 dev 并推送。',
      });
      expect(watchdog.hasPendingCommitmentTimer(brain.name)).toBe(true);
      expect(watchdog.getStateSnapshot(brain.name).pendingCommitments).toHaveLength(1);

      // 3 follow-up turns do NOT trigger yet; 4th triggers commitment_followup.
      watchdog.recordSubstantiveTurn(brain.name, { assistantText: 'Turn 1 update.' });
      watchdog.recordSubstantiveTurn(brain.name, { assistantText: 'Turn 2 update.' });
      watchdog.recordSubstantiveTurn(brain.name, { assistantText: 'Turn 3 update.' });
      expect(dispatchToAdvisor).not.toHaveBeenCalled();

      watchdog.recordSubstantiveTurn(brain.name, { assistantText: 'Turn 4 update.' });
      await vi.waitFor(() => expect(dispatchToAdvisor).toHaveBeenCalledTimes(1));
      const sentPrompt = dispatchToAdvisor.mock.calls[0]?.[1] ?? '';
      expect(sentPrompt).toContain('## Tracked Commitments & Active Automation');
      expect(sentPrompt).toContain('等 CI 绿了我就合入 dev');
      expect(sentPrompt).toContain('Follow-up release gate');
      expect(sentPrompt).toContain('dependsOn=1');
      expect(sentPrompt).toContain('CI monitor');

      await vi.waitFor(() => expect(notifyBrain).toHaveBeenCalledTimes(1));
      expect(notifyBrain.mock.calls[0]?.[1]).toContain('pair_create(dependsOn)');
      expect(emitTimeline).toHaveBeenCalledTimes(1);
      expect(broadcastAlert).toHaveBeenCalledTimes(1);
      // Evaluated commitment pruned so it cannot re-alert in a loop.
      expect(watchdog.getStateSnapshot(brain.name).pendingCommitments).toEqual([]);
      expect(watchdog.hasPendingCommitmentTimer(brain.name)).toBe(false);

      // Acknowledge the alert and advance past cooldown.
      const alertId = watchdog.getStateSnapshot(brain.name).pendingAlertId!;
      expect(watchdog.acknowledgeAlert(brain.name, alertId).ok).toBe(true);
      vi.setSystemTime(baseNow + ADVISORY_DRIFT_DEFAULTS.cooldownMs + 60_000);

      // New commitment followed by idle timeout (15m) triggers SILENT_OK and prunes cleanly.
      dispatchToAdvisor.mockResolvedValueOnce(ADVISORY_DRIFT_SILENT_OK);
      watchdog.recordSubstantiveTurn(brain.name, {
        assistantText: 'Once staging recovers, I will rerun the smoke test.',
      });
      expect(watchdog.hasPendingCommitmentTimer(brain.name)).toBe(true);
      await vi.advanceTimersByTimeAsync(ADVISORY_COMMITMENT_DEFAULTS.commitmentIdleDelayMs + 50);
      await vi.waitFor(() => expect(dispatchToAdvisor).toHaveBeenCalledTimes(2));
      expect(watchdog.getStateSnapshot(brain.name).pendingCommitments).toEqual([]);
      expect(watchdog.hasPendingCommitmentTimer(brain.name)).toBe(false);
      expect(notifyBrain).toHaveBeenCalledTimes(1);

      // Empty pendingCommitments bails cleanly without calling advisor.
      const emptyRes = await watchdog.evaluateTrigger(brain.name, ADVISORY_DRIFT_TRIGGERS.COMMITMENT_FOLLOWUP);
      expect(emptyRes).toEqual({ triggered: false, reason: 'no_pending_commitments' });
      expect(dispatchToAdvisor).toHaveBeenCalledTimes(2);

      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never arms timers or dispatches commitment_followup when mode=off, advisorCount=0, and preserves legacy SQLite rows', async () => {
    vi.useFakeTimers();
    try {
      const offBrain = makeBrain({
        transportConfig: {
          advisoryCouncil: {
            templateId: 'lightweight_1',
            slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', sessionName: 'deck_sub_adv1' }],
            driftWatchdogMode: 'off',
            updatedAt: 1000,
          },
        },
      });
      const advisor = makeAdvisor();
      const dispatchToAdvisor = vi.fn(async () => ADVISORY_DRIFT_SILENT_OK);

      const offWatchdog = new AdvisoryCouncilDriftWatchdog({
        getSession: (name) => (name === offBrain.name ? offBrain : undefined),
        listSessions: () => [offBrain, advisor],
        stateStore: makeMemoryStateStore(),
        dispatchToAdvisor,
      });
      offWatchdog.recordSubstantiveTurn(offBrain.name, { assistantText: '等 CI 绿了我就合入 dev。' });
      expect(offWatchdog.hasPendingCommitmentTimer(offBrain.name)).toBe(false);
      expect(offWatchdog.getStateSnapshot(offBrain.name).pendingCommitments).toEqual([]);
      await vi.advanceTimersByTimeAsync(ADVISORY_COMMITMENT_DEFAULTS.commitmentIdleDelayMs + 50);
      expect(dispatchToAdvisor).not.toHaveBeenCalled();

      const noAdvisorBrain = makeBrain();
      const noAdvisorWatchdog = new AdvisoryCouncilDriftWatchdog({
        getSession: (name) => (name === noAdvisorBrain.name ? noAdvisorBrain : undefined),
        listSessions: () => [noAdvisorBrain],
        stateStore: makeMemoryStateStore(),
        dispatchToAdvisor,
      });
      noAdvisorWatchdog.recordSubstantiveTurn(noAdvisorBrain.name, { assistantText: 'Later I will push the tag.' });
      expect(noAdvisorWatchdog.hasPendingCommitmentTimer(noAdvisorBrain.name)).toBe(false);
      expect(dispatchToAdvisor).not.toHaveBeenCalled();

      // Verify persistence + restart recovery + expiry cleanup against real isolated SQLite store & legacy rows.
      const prevHome = process.env.IMCODES_HOME;
      const { mkdtempSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const { createRequire } = await import('node:module');
      const tempHome = mkdtempSync(join(tmpdir(), 'imcodes-drift-mc-'));
      process.env.IMCODES_HOME = tempHome;
      try {
        const restartBase = 1_700_000_000_000;
        vi.setSystemTime(restartBase);
        const expiredBrain = makeBrain({ name: 'deck_expired_brain' });
        const expiredAdvisor = makeAdvisor({ name: 'deck_sub_exp_adv', parentSession: expiredBrain.name });

        const sqlWatchdog1 = new AdvisoryCouncilDriftWatchdog({
          getSession: (name) => (name === noAdvisorBrain.name ? noAdvisorBrain : name === expiredBrain.name ? expiredBrain : undefined),
          listSessions: () => [noAdvisorBrain, advisor, expiredBrain, expiredAdvisor],
          isOrgBound: () => false,
        });
        sqlWatchdog1.recordSubstantiveTurn(noAdvisorBrain.name, { assistantText: '稍后我会补上测试。' });
        sqlWatchdog1.recordSubstantiveTurn(expiredBrain.name, {
          assistantText: '过会儿我再清理旧日志。',
          now: restartBase - ADVISORY_COMMITMENT_DEFAULTS.commitmentTtlMs - 60_000,
        });
        sqlWatchdog1.dispose();

        // Insert a genuine legacy SQLite row missing `pendingCommitments`.
        const req = createRequire(import.meta.url);
        const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite');
        const db = new DatabaseSync(join(tempHome, 'advisory-council-drift.sqlite'));
        db.prepare(`
          INSERT OR REPLACE INTO advisory_council_drift_state (session_name, state_json, updated_at)
          VALUES (?, ?, ?)
        `).run(
          'deck_legacy_brain',
          JSON.stringify({
            lastAuditedEventSeq: 3,
            lastAuditedAt: 1000,
            nonL1TurnsSinceLastAudit: 0,
            consecutiveRetryCount: 0,
            lastHumanMessageAt: 0,
            pendingAlertId: null,
            pendingAlertClass: null,
            unresolvedRepeatCount: 0,
          }),
          restartBase,
        );
        db.close();

        // Reload with a fresh instance simulating daemon restart with NO new messages.
        __resetAdvisoryCouncilDriftWatchdogForTests();
        const restartDispatch = vi.fn(async () =>
          JSON.stringify({
            driftClass: ADVISORY_DRIFT_CLASSES.MISSED_COMMITMENT,
            summary: 'Restored commitment was still forgotten after restart.',
          }),
        );
        const restartNotify = vi.fn();
        const sqlWatchdog2 = new AdvisoryCouncilDriftWatchdog({
          getSession: (name) => (name === noAdvisorBrain.name ? noAdvisorBrain : name === expiredBrain.name ? expiredBrain : undefined),
          listSessions: () => [noAdvisorBrain, advisor, expiredBrain, expiredAdvisor],
          isOrgBound: () => false,
          readDigestContext: async () => ({ summary: '', activeRules: '', recentTurns: [] }),
          dispatchToAdvisor: restartDispatch,
          notifyBrain: restartNotify,
          emitTimeline: vi.fn(),
          broadcastAlert: vi.fn(),
        });
        expect(sqlWatchdog2.getStateSnapshot('deck_legacy_brain').pendingCommitments).toEqual([]);
        const restoredCount = sqlWatchdog2.restorePendingCommitmentTimers();
        expect(restoredCount).toBe(1);
        expect(sqlWatchdog2.getStateSnapshot(expiredBrain.name).pendingCommitments).toEqual([]);
        expect(sqlWatchdog2.hasPendingCommitmentTimer(expiredBrain.name)).toBe(false);
        expect(sqlWatchdog2.hasPendingCommitmentTimer(noAdvisorBrain.name)).toBe(true);

        // Advance past idle deadline with zero new messages -> fires once and prunes.
        await vi.advanceTimersByTimeAsync(ADVISORY_COMMITMENT_DEFAULTS.commitmentIdleDelayMs + 100);
        await vi.waitFor(() => expect(restartDispatch).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(restartNotify).toHaveBeenCalledTimes(1));
        expect(sqlWatchdog2.getStateSnapshot(noAdvisorBrain.name).pendingCommitments).toEqual([]);
        expect(sqlWatchdog2.hasPendingCommitmentTimer(noAdvisorBrain.name)).toBe(false);

        // Ensure it does not fire a second time.
        await vi.advanceTimersByTimeAsync(ADVISORY_DRIFT_DEFAULTS.cooldownMs + 60_000);
        expect(restartDispatch).toHaveBeenCalledTimes(1);
        sqlWatchdog2.dispose();
      } finally {
        __resetAdvisoryCouncilDriftWatchdogForTests();
        if (prevHome === undefined) delete process.env.IMCODES_HOME;
        else process.env.IMCODES_HOME = prevHome;
        rmSync(tempHome, { recursive: true, force: true });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('reschedules the single idle timer across human_active, cooldown, pending_alert/ack, and in-flight arrivals without losing or duplicating reminders', async () => {
    vi.useFakeTimers();
    try {
      const t0 = 200_000_000;
      vi.setSystemTime(t0);
      const brain = makeBrain();
      const advisor = makeAdvisor();
      const stateStore = makeMemoryStateStore();
      const dispatchToAdvisor = vi.fn(async () =>
        JSON.stringify({
          driftClass: ADVISORY_DRIFT_CLASSES.MISSED_COMMITMENT,
          summary: 'Deferred commitment still pending.',
        }),
      );
      const notifyBrain = vi.fn();

      const wd = new AdvisoryCouncilDriftWatchdog({
        getSession: (name) => (name === brain.name ? brain : undefined),
        listSessions: () => [brain, advisor],
        stateStore,
        isOrgBound: () => false,
        readDigestContext: async () => ({ summary: '', activeRules: '', recentTurns: [] }),
        dispatchToAdvisor,
        notifyBrain,
        emitTimeline: vi.fn(),
        broadcastAlert: vi.fn(),
      });

      // 1. Human activity at t=5m shifts t=0 promise deadline from t=15m to t=20m.
      wd.recordSubstantiveTurn(brain.name, { assistantText: '过会儿我再做 X。' });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      wd.recordHumanMessage(brain.name);
      await vi.advanceTimersByTimeAsync(10 * 60_000); // t=15m
      expect(dispatchToAdvisor).not.toHaveBeenCalled();
      expect(wd.hasPendingCommitmentTimer(brain.name)).toBe(true);
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 100); // t=20m+
      await vi.waitFor(() => expect(dispatchToAdvisor).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(notifyBrain).toHaveBeenCalledTimes(1));
      expect(wd.getStateSnapshot(brain.name).pendingCommitments).toEqual([]);

      // 2. Pending alert blocks a new commitment; acknowledgeAlert resumes it after cooldown.
      const alertId1 = wd.getStateSnapshot(brain.name).pendingAlertId!;
      await vi.advanceTimersByTimeAsync(60_000); // 1m after last audit (in 30m cooldown)
      wd.recordSubstantiveTurn(brain.name, { assistantText: '后续我再补测试。' });
      expect(wd.hasPendingCommitmentTimer(brain.name)).toBe(false); // paused while pendingAlertId exists
      wd.acknowledgeAlert(brain.name, alertId1);
      expect(wd.hasPendingCommitmentTimer(brain.name)).toBe(true); // re-armed for cooldown end

      await vi.advanceTimersByTimeAsync(15 * 60_000); // t=16m after last audit -> still in cooldown
      expect(dispatchToAdvisor).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15 * 60_000); // t=31m after last audit -> cooldown ended
      await vi.waitFor(() => expect(dispatchToAdvisor).toHaveBeenCalledTimes(2));
      expect(wd.getStateSnapshot(brain.name).pendingCommitments).toEqual([]);

      // 3. Acknowledge second alert, advance past cooldown, verify earlier commitment deadline is NOT pushed back
      //    and a second commitment arriving while the first is in-flight survives and fires after cooldown.
      wd.acknowledgeAlert(brain.name, wd.getStateSnapshot(brain.name).pendingAlertId!);
      await vi.advanceTimersByTimeAsync(ADVISORY_DRIFT_DEFAULTS.cooldownMs + 60_000);

      let releaseFirst!: (v: string) => void;
      dispatchToAdvisor.mockImplementationOnce(() => new Promise<string>((resolve) => { releaseFirst = resolve; }));
      wd.recordSubstantiveTurn(brain.name, { assistantText: '稍后我会补上文档。' });
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      wd.recordSubstantiveTurn(brain.name, { assistantText: '晚点我再清理临时分支。' });
      // Fires at t+15m (NOT pushed to t+29m).
      await vi.advanceTimersByTimeAsync(60_000 + 50);
      await vi.waitFor(() => expect(dispatchToAdvisor).toHaveBeenCalledTimes(3));
      // Commitment arriving while in-flight is preserved after first evaluation resolves.
      wd.recordSubstantiveTurn(brain.name, { assistantText: '过一会儿我去验证灰度指标。' });
      releaseFirst(ADVISORY_DRIFT_SILENT_OK);
      await vi.waitFor(() => expect(wd.getStateSnapshot(brain.name).pendingCommitments?.length).toBe(2));
      expect(wd.hasPendingCommitmentTimer(brain.name)).toBe(true);

      dispatchToAdvisor.mockResolvedValueOnce(ADVISORY_DRIFT_SILENT_OK);
      await vi.advanceTimersByTimeAsync(ADVISORY_DRIFT_DEFAULTS.cooldownMs + 100);
      await vi.waitFor(() => expect(dispatchToAdvisor).toHaveBeenCalledTimes(4));
      expect(wd.getStateSnapshot(brain.name).pendingCommitments).toEqual([]);
      expect(wd.hasPendingCommitmentTimer(brain.name)).toBe(false);

      wd.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
