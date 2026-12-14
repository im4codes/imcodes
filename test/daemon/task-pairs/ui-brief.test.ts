import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../../src/store/session-store.js';
import { removeSession, upsertSession } from '../../../src/store/session-store.js';
import { TaskPairStore, setTaskPairStoreForTests, getTaskPairStore } from '../../../src/daemon/task-pairs/store.js';
import { setTaskPairDeliveryDepsForTests } from '../../../src/daemon/task-pairs/delivery.js';
import { TaskPairService, resetTaskPairTerminalStreamRecoveryForTests } from '../../../src/daemon/task-pairs/service.js';
import { toGlobalTaskFleetSnapshotPair } from '../../../src/daemon/task-pairs/fleet-snapshot.js';
import { timelineEmitter } from '../../../src/daemon/timeline-emitter.js';
import { formatCollabTaskShortSummary } from '../../../shared/cross-server-collab.js';
import { TASK_PAIR_BRIEF_ERROR, TASK_PAIR_BRIEF_MSG } from '../../../shared/task-pair-brief.js';

const PROJECT = 'uibriefproj';
const BRAIN = 'deck_uibriefproj_brain';
const EXEC = 'deck_sub_uibrief_exec';
const AUD = 'deck_sub_uibrief_aud';

function session(name: string, role: SessionRecord['role']): SessionRecord {
  return {
    name,
    projectName: PROJECT,
    role,
    agentType: 'claude-code-sdk',
    projectDir: `/tmp/${PROJECT}`,
    state: 'idle',
    sessionInstanceId: `inst_${name}`,
    runtimeEpoch: `epoch_${name}`,
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
  } as SessionRecord;
}

describe('TaskPairService.getPairBriefForUi', () => {
  const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
  let service: TaskPairService;

  beforeEach(() => {
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    resetTaskPairTerminalStreamRecoveryForTests();
    setTaskPairDeliveryDepsForTests({
      send: vi.fn(async () => ({ ok: true as const })),
    });
    for (const s of [session(BRAIN, 'brain'), session(EXEC, 'w1'), session(AUD, 'w2')]) {
      upsertSession(s);
    }
    service = new TaskPairService();
  });

  afterEach(() => {
    for (const name of [BRAIN, EXEC, AUD]) removeSession(name);
    if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
    else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
  });

  it('returns brief text, revision, and parsed checklist counts for an existing pair', () => {
    const brief = [
      '### Goal',
      'Expose brief viewer in Task Mode.',
      '',
      '### Acceptance',
      '- [x][x] 1. Add brief endpoint',
      '- [x][ ] 2. Build floating HUD modal',
      '- [ ][ ] 3. Add tests',
    ].join('\n');

    service.applyMarker({
      project: PROJECT,
      writer: BRAIN,
      marker: {
        verb: 'DISPATCH',
        knownVerb: 'DISPATCH',
        taskId: 'tsk_brief_1',
        attrs: { executor: EXEC, auditor: AUD, title: 'Brief HUD' },
        brief,
      },
      source: 'mcp',
      eventId: 'ev-dispatch-brief-1',
      suppressAutomaticBrief: true,
    });

    const stored = getTaskPairStore().getPair(PROJECT, 'tsk_brief_1');
    expect(stored).toBeDefined();

    const res = service.getPairBriefForUi(' tsk_brief_1 ');
    expect(res.ok).toBe(true);
    expect(res.taskId).toBe('tsk_brief_1');
    expect(res.brief).toBe(brief);
    expect(res.briefRevision).toMatch(/^[0-9a-f]{16}$/);
    expect(res.checklist).toEqual({ total: 3, implemented: 2, audited: 1 });
    expect(typeof res.updatedAt).toBe('number');
  });

  it('returns invalid_request, not_found, or empty brief cleanly', () => {
    expect(service.getPairBriefForUi('   ')).toEqual({
      ok: false,
      error: TASK_PAIR_BRIEF_ERROR.INVALID_REQUEST,
    });

    expect(service.getPairBriefForUi('tsk_missing')).toEqual({
      ok: false,
      taskId: 'tsk_missing',
      error: TASK_PAIR_BRIEF_ERROR.NOT_FOUND,
    });

    service.applyMarker({
      project: PROJECT,
      writer: BRAIN,
      marker: {
        verb: 'QUEUE',
        knownVerb: 'QUEUE',
        taskId: 'tsk_empty_brief',
        attrs: { title: 'No brief' },
      },
      source: 'mcp',
      eventId: 'ev-queue-empty',
      suppressAutomaticBrief: true,
    });

    const emptyRes = service.getPairBriefForUi('tsk_empty_brief');
    expect(emptyRes).toMatchObject({
      ok: true,
      taskId: 'tsk_empty_brief',
      brief: '',
      checklist: { total: 0, implemented: 0, audited: 0 },
    });
    expect(emptyRes.briefRevision).toBeUndefined();
  });

  it('defines matching wire request/response message names', () => {
    expect(TASK_PAIR_BRIEF_MSG.REQUEST).toBe('task_pair.brief_request');
    expect(TASK_PAIR_BRIEF_MSG.RESPONSE).toBe('task_pair.brief_response');
  });

  it('persists full marker verdict beyond 4000 chars and returns untruncated numbered findings via getPairBriefForUi', () => {
    service.applyMarker({
      project: PROJECT,
      writer: BRAIN,
      marker: {
        verb: 'DISPATCH',
        knownVerb: 'DISPATCH',
        taskId: 'tsk_brief_audit',
        attrs: { executor: EXEC, auditor: AUD, title: 'Long Audit Sentinel Test' },
        brief: '- [x][ ] 1. Implement feature',
      },
      source: 'mcp',
      eventId: 'ev-dispatch-audit-1',
      suppressAutomaticBrief: true,
    });

    service.applyMarker({
      project: PROJECT,
      writer: EXEC,
      marker: {
        verb: 'READY_FOR_AUDIT',
        knownVerb: 'READY_FOR_AUDIT',
        taskId: 'tsk_brief_audit',
        attrs: { path: '/tmp/dir' },
      },
      source: 'timeline',
      eventId: 'ev-ready-audit-1',
    });

    const longBody = 'Z'.repeat(4200);
    const tailSentinel = 'TAIL_SENTINEL_FINDING_2_AFTER_4200';
    const tailProposal = 'TAIL_SENTINEL_PROPOSAL_FIX_99';
    const reworkTurn = [
      'Summary: Rework required after deep review.',
      `[P0] First item (${longBody})`,
      'Location: src/first.ts:10',
      'Proposal: Fix first item',
      `[P0] Second item at very end ${tailSentinel}`,
      'Location: src/second.ts:99',
      `Proposal: Apply full solution ${tailProposal}`,
      '',
      '<!-- IMCODES_TASK REWORK tsk_brief_audit blocking=P0 p0=2 p1=0 -->',
    ].join('\n');

    service.applyMarker({
      project: PROJECT,
      writer: AUD,
      marker: {
        verb: 'REWORK',
        knownVerb: 'REWORK',
        taskId: 'tsk_brief_audit',
        attrs: { blocking: 'P0', p0: '2', p1: '0' },
      },
      source: 'timeline',
      turnText: reworkTurn,
      eventId: 'ev-rework-audit-1',
    });

    const persisted = getTaskPairStore().getPair(PROJECT, 'tsk_brief_audit');
    expect(persisted?.state.lastVerdict?.noticeText?.length).toBe(4000);
    expect(persisted?.state.lastVerdict?.fullNoticeText).toContain(tailProposal);

    const briefRes = service.getPairBriefForUi('tsk_brief_audit');
    expect(briefRes.ok).toBe(true);
    expect(briefRes.lastAudit).toBeDefined();
    expect(briefRes.lastAudit!.verb).toBe('REWORK');
    expect(briefRes.lastAudit!.blockingCount).toBe(2);
    expect(briefRes.lastAudit!.findings).toHaveLength(2);
    expect(briefRes.lastAudit!.findings[1]).toMatchObject({
      index: 2,
      severity: 'P0',
      blocking: true,
      location: 'src/second.ts:99',
    });
    expect(briefRes.lastAudit!.findings[1]!.summary).toContain(tailSentinel);
    expect(briefRes.lastAudit!.findings[1]!.proposal).toContain(tailProposal);
  });

  it('does not project unapplied/held verdicts to brief or timeline events, and clears lastAudit on applied NEXT_ROUND', async () => {
    const { timelineEmitter } = await import('../../../src/daemon/timeline-emitter.js');
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const off = timelineEmitter.on((ev) => {
      if (ev.sessionId === BRAIN && ev.type === 'task_pair.event') {
        emitted.push({ type: ev.type, payload: ev.payload });
      }
    });
    try {
      service.applyMarker({
        project: PROJECT,
        writer: BRAIN,
        marker: {
          verb: 'DISPATCH',
          knownVerb: 'DISPATCH',
          taskId: 'tsk_held_flow',
          attrs: { executor: EXEC, auditor: AUD, title: 'Held Verdict Lifecycle' },
          brief: '- [x][ ] 1. Task',
        },
        source: 'mcp',
        eventId: 'ev-held-dispatch',
        suppressAutomaticBrief: true,
      });

      service.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: {
          verb: 'READY_FOR_AUDIT',
          knownVerb: 'READY_FOR_AUDIT',
          taskId: 'tsk_held_flow',
          attrs: { path: '/tmp/dir' },
        },
        source: 'timeline',
        eventId: 'ev-held-ready',
      });

      // Inconsistent PASS (with p0=1) is held -> brief.lastAudit must be undefined & event must NOT emit lastAudit
      const heldTransition = service.applyMarker({
        project: PROJECT,
        writer: AUD,
        marker: {
          verb: 'PASS',
          knownVerb: 'PASS',
          taskId: 'tsk_held_flow',
          attrs: { p0: '1' },
        },
        source: 'timeline',
        turnText: '[P0] Still failing check\n<!-- IMCODES_TASK PASS tsk_held_flow p0=1 -->',
        eventId: 'ev-held-pass',
      });
      expect(heldTransition.effect).toBe('verdict_held');
      expect(service.getPairBriefForUi('tsk_held_flow').lastAudit).toBeUndefined();
      expect(emitted.at(-1)?.payload.effect).toBe('verdict_held');
      expect(emitted.at(-1)?.payload.lastAudit).toBeUndefined();

      // Rejected NEXT_ROUND while in_audit (effect=recorded) must NOT clear audit state
      const rejectedNext = service.applyMarker({
        project: PROJECT,
        writer: BRAIN,
        marker: {
          verb: 'NEXT_ROUND',
          knownVerb: 'NEXT_ROUND',
          taskId: 'tsk_held_flow',
          attrs: {},
        },
        source: 'mcp',
        eventId: 'ev-rejected-next-round',
      });
      expect(rejectedNext.effect).toBe('recorded');
      expect(emitted.at(-1)?.payload.lastAudit).toBeUndefined();

      // Applied PASS emits consistent lastAudit
      const passTransition = service.applyMarker({
        project: PROJECT,
        writer: AUD,
        marker: {
          verb: 'PASS',
          knownVerb: 'PASS',
          taskId: 'tsk_held_flow',
          attrs: { p0: '0' },
        },
        source: 'timeline',
        turnText: 'Summary: Clean pass.\n<!-- IMCODES_TASK PASS tsk_held_flow p0=0 -->',
        eventId: 'ev-applied-pass',
      });
      expect(passTransition.effect).toBe('verdict');
      expect(service.getPairBriefForUi('tsk_held_flow').lastAudit?.verb).toBe('PASS');
      expect(emitted.at(-1)?.payload.lastAudit).toMatchObject({ verb: 'PASS', round: 1, blockingCount: 0 });

      // Applied NEXT_ROUND emits explicit lastAudit: null and clears getPairBriefForUi().lastAudit
      const nextRound = service.applyMarker({
        project: PROJECT,
        writer: BRAIN,
        marker: {
          verb: 'NEXT_ROUND',
          knownVerb: 'NEXT_ROUND',
          taskId: 'tsk_held_flow',
          attrs: {},
        },
        source: 'mcp',
        eventId: 'ev-applied-next-round',
      });
      expect(nextRound.effect).toBe('next_round');
      expect(service.getPairBriefForUi('tsk_held_flow').lastAudit).toBeUndefined();
      expect(emitted.at(-1)?.payload.effect).toBe('next_round');
      expect(emitted.at(-1)?.payload.lastAudit).toBeNull();
    } finally {
      off();
    }
  });

  it('preserves full 550-char liveSummary and accurate cumulative reworkCount across CHECK bursts via getPairBriefForUi', () => {
    service.applyMarker({
      project: PROJECT,
      writer: BRAIN,
      marker: {
        verb: 'DISPATCH',
        knownVerb: 'DISPATCH',
        taskId: 'tsk_full_summary_and_burst',
        attrs: { executor: EXEC, auditor: AUD, title: 'Full Summary And Burst' },
        brief: '- [ ][ ] 1. Step 1',
      },
      source: 'mcp',
      eventId: 'ev-fsb-dispatch',
      suppressAutomaticBrief: true,
    });

    // Simulate 19 REWORK rounds (30 CHECKs before each) + trailing 50 CHECKs + active 550-char progress & blockedNote:
    let evIdx = 0;
    for (let r = 1; r <= 19; r += 1) {
      service.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: 'tsk_full_summary_and_burst', attrs: { path: '/tmp/dir' } },
        source: 'timeline',
        eventId: `ev-fsb-ready-${r}`,
      });
      for (let c = 1; c <= 30; c += 1) {
        evIdx += 1;
        service.applyMarker({
          project: PROJECT,
          writer: EXEC,
          marker: { verb: 'CHECK', knownVerb: 'CHECK', taskId: 'tsk_full_summary_and_burst', attrs: { box: 'implemented', items: '1', checked: c % 2 === 1 ? 'true' : 'false' } },
          source: 'timeline',
          eventId: `ev-fsb-chk-${evIdx}`,
        });
      }
      service.applyMarker({
        project: PROJECT,
        writer: AUD,
        marker: { verb: 'REWORK', knownVerb: 'REWORK', taskId: 'tsk_full_summary_and_burst', attrs: { blocking: 'P0', p0: String(20 - r), p1: '0' } },
        source: 'timeline',
        turnText: r === 19
          ? `Summary: Round 19 ${'R'.repeat(530)}TAIL_REWORK_550\n<!-- IMCODES_TASK REWORK tsk_full_summary_and_burst blocking=P0 p0=1 p1=0 -->`
          : `Summary: Round ${r}\n<!-- IMCODES_TASK REWORK tsk_full_summary_and_burst blocking=P0 p0=${20 - r} p1=0 -->`,
        eventId: `ev-fsb-rework-${r}`,
      });
    }

    const briefRework = service.getPairBriefForUi('tsk_full_summary_and_burst');
    expect(briefRework.reworkCount).toBe(19);
    expect(briefRework.auditHistory).toHaveLength(8);
    expect(briefRework.auditHistory?.[7]).toEqual({ round: 19, verb: 'REWORK', p0: 1, p1: 0 });
    expect(briefRework.liveSummary).toContain('TAIL_REWORK_550');
    const storedRework = getTaskPairStore().getPair(PROJECT, 'tsk_full_summary_and_burst')!;
    expect(formatCollabTaskShortSummary(toGlobalTaskFleetSnapshotPair(storedRework).liveSummary)?.length).toBeLessThanOrEqual(140);

    // Advance into in_audit (verdict no longer shadows live active progress), then emit 550-char active progress:
    service.applyMarker({
      project: PROJECT,
      writer: EXEC,
      marker: { verb: 'READY_FOR_AUDIT', knownVerb: 'READY_FOR_AUDIT', taskId: 'tsk_full_summary_and_burst', attrs: { path: '/tmp/dir' } },
      source: 'timeline',
      eventId: 'ev-fsb-ready-20',
    });

    const tailProg = 'TAIL_PROGRESS_550_MARKER';
    const longProgress = `${'X'.repeat(550 - tailProg.length)}${tailProg}`;
    try {
      timelineEmitter.emit(AUD, 'assistant.text', { text: longProgress, streaming: false }, { ts: Date.now() + 10_000, eventId: 'ev-fsb-prog' });
      const briefProg = service.getPairBriefForUi('tsk_full_summary_and_burst');
      expect(briefProg.liveSummary).toBe(longProgress);
      expect(briefProg.liveSummary).toContain(tailProg);

      const storedProg = getTaskPairStore().getPair(PROJECT, 'tsk_full_summary_and_burst')!;
      const compactProg = formatCollabTaskShortSummary(toGlobalTaskFleetSnapshotPair(storedProg).liveSummary);
      expect(compactProg?.length).toBe(140);

      // Now add 550-char blockedNote and verify detail keeps full tail while list summary caps at 140 chars:
      const tailBlocked = 'TAIL_BLOCKED_550_MARKER';
      const longBlocked = `${'Y'.repeat(550 - tailBlocked.length)}${tailBlocked}`;
      service.applyMarker({
        project: PROJECT,
        writer: EXEC,
        marker: { verb: 'BLOCKED', knownVerb: 'BLOCKED', taskId: 'tsk_full_summary_and_burst', attrs: { note: longBlocked } },
        source: 'timeline',
        eventId: 'ev-fsb-blocked',
      });
      const briefBlocked = service.getPairBriefForUi('tsk_full_summary_and_burst');
      expect(briefBlocked.liveSummary).toBe(longBlocked);
      expect(briefBlocked.liveSummary).toContain(tailBlocked);
      const storedBlocked = getTaskPairStore().getPair(PROJECT, 'tsk_full_summary_and_burst')!;
      expect(formatCollabTaskShortSummary(toGlobalTaskFleetSnapshotPair(storedBlocked).liveSummary)?.length).toBe(140);
    } finally {
      timelineEmitter.forgetSession(AUD);
    }
  });

  it('backfills legacy pair lacking reworkCount/auditHistory before service verdict and prune, preserving 4 reworks and [4,3,2,1] in snapshot & getPairBriefForUi', () => {
    const store = getTaskPairStore();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const old89d = now - 89 * dayMs;

    // Seed legacy upgraded task row without reworkCount / auditHistory / auditProgressBackfilled:
    store.savePair(PROJECT, {
      taskId: 'tsk_legacy_upgrade_prune',
      brain: BRAIN,
      executor: EXEC,
      auditor: AUD,
      title: 'Legacy Upgraded Task',
      status: 'in_audit',
      flags: [],
      flagSides: {},
      round: 4,
      blocking: ['P0'],
      blockingSource: 'config',
      previousAuditors: [],
      previousExecutors: [],
      capCounts: {},
      capRound: 4,
      material: { kind: 'dir', path: '/tmp/dir', at: now - 5_000 },
      brief: '- [x][ ] 1. Upgraded step',
      createdAt: old89d,
      updatedAt: now - 1_000,
    });
    for (const [r, p0] of [[1, 4], [2, 3], [3, 2]] as const) {
      store.recordEvent({
        id: `ev-ui-leg-${r}`,
        project: PROJECT,
        taskId: 'tsk_legacy_upgrade_prune',
        writer: AUD,
        role: 'auditor',
        verb: 'REWORK',
        attrs: { __round: String(r), p0: String(p0), p1: '0' },
        effect: 'verdict',
        unusual: false,
        source: 'mcp',
        fromStatus: 'in_audit',
        toStatus: 'rework',
        at: old89d + r * 1000,
      });
    }

    // Apply round 4 REWORK (p0=1) through service, then prune 89d-old events:
    const tr = service.applyMarker({
      project: PROJECT,
      writer: AUD,
      marker: { verb: 'REWORK', knownVerb: 'REWORK', taskId: 'tsk_legacy_upgrade_prune', attrs: { blocking: 'P0', p0: '1' } },
      source: 'timeline',
      turnText: 'Summary: Round 4\n<!-- IMCODES_TASK REWORK tsk_legacy_upgrade_prune blocking=P0 p0=1 -->',
      eventId: 'ev-ui-leg-4',
      now,
    });
    expect(tr.effect).toBe('verdict');

    store.prune(now + 2 * dayMs);
    expect(store.listEvents(PROJECT, 'tsk_legacy_upgrade_prune', 10)).toHaveLength(1); // only round 4 event survives; rounds 1..3 expired

    const snap = toGlobalTaskFleetSnapshotPair(store.getPair(PROJECT, 'tsk_legacy_upgrade_prune')!);
    const briefRes = service.getPairBriefForUi('tsk_legacy_upgrade_prune');
    const expectedHistory = [
      { round: 1, verb: 'REWORK', p0: 4, p1: 0 },
      { round: 2, verb: 'REWORK', p0: 3, p1: 0 },
      { round: 3, verb: 'REWORK', p0: 2, p1: 0 },
      { round: 4, verb: 'REWORK', p0: 1, p1: 0 },
    ];
    expect(snap.reworkCount).toBe(4);
    expect(snap.auditHistory).toEqual(expectedHistory);
    expect(briefRes.reworkCount).toBe(4);
    expect(briefRes.auditHistory).toEqual(expectedHistory);
  });
});
