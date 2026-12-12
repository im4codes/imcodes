import { describe, expect, it } from 'vitest';
import en from '../src/i18n/locales/en.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import { buildPassDoneNoticeMessage } from '../../src/daemon/task-pairs/messages.js';
import { parseTaskPairNotification } from '@shared/task-pair-notification.js';
import type { TaskPairState } from '@shared/task-pair.js';
import { buildTaskPairProgression, type TaskPairMergedEventEntry } from '../src/task-pair-progression.js';
import { isAppliedReworkTimelineEvent, resolveTaskPairMergedReworkCount } from '../src/task-pair-rework.js';

function makeTranslator(locale: Record<string, unknown>) {
  return (key: string, opts?: Record<string, unknown>): string => {
    const parts = key.split('.');
    let cur: unknown = locale;
    for (const part of parts) {
      if (!cur || typeof cur !== 'object') return key;
      cur = (cur as Record<string, unknown>)[part];
    }
    if (typeof cur !== 'string') return key;
    if (!opts) return cur;
    return cur.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(opts[name] ?? ''));
  };
}

const tEn = makeTranslator(en as unknown as Record<string, unknown>);
const tZh = makeTranslator(zhCN as unknown as Record<string, unknown>);

function entry(id: string, payload: Record<string, unknown>): TaskPairMergedEventEntry {
  return { eventId: id, payload: { taskId: 'tsk_prog', ...payload }, ts: 1_700_000_000_000 };
}

describe('buildTaskPairProgression', () => {
  it('preserves prior behavior for non-rework lifecycles', () => {
    const three = buildTaskPairProgression([
      entry('1', { verb: 'DISPATCH', toStatus: 'working' }),
      entry('2', { verb: 'READY_FOR_AUDIT', toStatus: 'in_audit' }),
      entry('3', { verb: 'PASS', toStatus: 'passed', severityCounts: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 } }),
    ], tEn);
    expect(three.hasRework).toBe(false);
    expect(three.rawCount).toBe(3);
    expect(three.trail.map((item) => (item.kind === 'step' ? item.step.label : '…'))).toEqual([tEn('taskPair.status.working'), tEn('taskPair.status.in_audit')]);
    expect(three.latest.label).toBe('Audit passed');
    expect(three.latest.p0Count).toBeUndefined();

    const five = buildTaskPairProgression([
      entry('1', { verb: 'QUEUE', toStatus: 'queued' }),
      entry('2', { verb: 'DISPATCH', toStatus: 'working' }),
      entry('3', { verb: 'READY_FOR_AUDIT', toStatus: 'in_audit' }),
      entry('4', { verb: 'PASS', toStatus: 'passed' }),
      entry('5', { verb: 'DONE', toStatus: 'done' }),
    ], tEn);
    expect(five.hasRework).toBe(false);
    expect(five.rawCount).toBe(5);
    expect(five.trail.map((item) => (item.kind === 'step' ? item.step.label : '…'))).toEqual([
      'Queued',
      '…',
      'Audit passed',
    ]);
    expect(five.latest.label).toBe('Done');
  });

  it('omits intermediate non-key states when rework exists and shows P0 count and round deltas', () => {
    const model = buildTaskPairProgression([
      entry('1', { verb: 'QUEUE', toStatus: 'queued' }),
      entry('2', { verb: 'DISPATCH', toStatus: 'working' }),
      entry('3', { verb: 'READY_FOR_AUDIT', toStatus: 'in_audit' }),
      entry('4', { verb: 'REWORK', toStatus: 'rework', round: 1, severityCounts: { P0: 5, P1: 2, P2: 0, P3: 0, P4: 0 } }),
      entry('5', { verb: 'WORKING', toStatus: 'working' }),
      entry('6', { verb: 'READY_FOR_AUDIT', toStatus: 'in_audit' }),
      entry('7', { verb: 'REWORK', toStatus: 'rework', round: 2, severityCounts: { P0: 2, P1: 1, P2: 0, P3: 0, P4: 0 } }),
      entry('8', { verb: 'WORKING', toStatus: 'working' }),
      entry('9', { verb: 'READY_FOR_AUDIT', toStatus: 'in_audit' }),
      entry('10', { verb: 'REWORK', toStatus: 'rework', round: 3, severityCounts: { P0: 2, P1: 0, P2: 0, P3: 0, P4: 0 } }),
      entry('11', { verb: 'WORKING', toStatus: 'working' }),
      entry('12', { verb: 'READY_FOR_AUDIT', toStatus: 'in_audit' }),
      entry('13', { verb: 'PASS', toStatus: 'passed', severityCounts: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 } }),
      entry('14', { verb: 'DONE', toStatus: 'done', severityCounts: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 } }),
    ], tZh);

    expect(model.hasRework).toBe(true);
    expect(model.rawCount).toBe(14);
    expect(model.trail.map((item) => (
      item.kind === 'ellipsis'
        ? { kind: 'ellipsis' }
        : { label: item.step.label, p0: item.step.p0Count, delta: item.step.p0Delta }
    ))).toEqual([
      { kind: 'ellipsis' },
      { label: '返工', p0: 5, delta: undefined },
      { label: '返工', p0: 2, delta: -3 },
      { label: '返工', p0: 2, delta: 0 },
      { label: '审核通过', p0: 0, delta: -2 },
    ]);
    expect(model.latest).toMatchObject({ label: '已完成', status: 'done', p0Count: undefined, p0Delta: undefined });
  });

  it('caps 4+ rework rounds to first, ellipsis, and last 2 rounds while preserving chronological deltas', () => {
    const model = buildTaskPairProgression([
      entry('1', { verb: 'DISPATCH', toStatus: 'working' }),
      entry('2', { verb: 'REWORK', toStatus: 'rework', round: 1, severityCounts: { P0: 8, P1: 0, P2: 0, P3: 0, P4: 0 } }),
      entry('3', { verb: 'WORKING', toStatus: 'working' }),
      entry('4', { verb: 'REWORK', toStatus: 'rework', round: 2, severityCounts: { P0: 6, P1: 0, P2: 0, P3: 0, P4: 0 } }),
      entry('5', { verb: 'WORKING', toStatus: 'working' }),
      entry('6', { verb: 'REWORK', toStatus: 'rework', round: 3, severityCounts: { P0: 3, P1: 0, P2: 0, P3: 0, P4: 0 } }),
      entry('7', { verb: 'WORKING', toStatus: 'working' }),
      entry('8', { verb: 'REWORK', toStatus: 'rework', round: 4, severityCounts: { P0: 4, P1: 0, P2: 0, P3: 0, P4: 0 } }),
      entry('9', { verb: 'PASS', toStatus: 'passed' }),
    ], tEn);

    expect(model.trail.map((item) => (
      item.kind === 'ellipsis'
        ? '…'
        : `${item.step.label}:${item.step.p0Count}:${item.step.p0Delta === undefined ? '' : item.step.p0Delta > 0 ? `+${item.step.p0Delta}` : String(item.step.p0Delta)}`
    ))).toEqual([
      '…',
      'Rework:8:',
      '…',
      'Rework:3:-3',
      'Rework:4:+1',
    ]);
    expect(model.latest).toMatchObject({ label: 'Audit passed', p0Count: 0, p0Delta: -4 });
  });

  it('handles missing severityCounts, lastAudit fallback, identical rework echoes, and NEXT_ROUND resets safely', () => {
    const model = buildTaskPairProgression([
      entry('1', { verb: 'REWORK', toStatus: 'rework', noticeText: 'Check boundary' }),
      entry('2', { verb: 'REWORK', toStatus: 'rework', noticeText: 'Check boundary' }),
      entry('3', { verb: 'WORKING', toStatus: 'working' }),
      entry('4', { verb: 'REWORK', toStatus: 'rework', lastAudit: { verb: 'REWORK', round: 2, counts: { p0: 120, p1: 0, p2: 0, p3: 0, p4: 0 }, blocking: ['P0'], blockingCount: 120, findingsCount: 120 } }),
      entry('5', { verb: 'PASS', toStatus: 'passed', verdictJudgement: 'inconsistent' }),
      entry('6', { verb: 'NEXT_ROUND', toStatus: 'working', deliveryRound: 2 }),
      entry('7', { verb: 'REWORK', toStatus: 'rework', noticeText: 'Audited pair rework blocking=P0 p0=3' }),
    ], tEn);

    expect(model.trail.map((item) => (
      item.kind === 'ellipsis' ? '…' : { status: item.step.status, p0: item.step.p0Count, delta: item.step.p0Delta }
    ))).toEqual([
      { status: 'rework', p0: undefined, delta: undefined },
      { status: 'rework', p0: 120, delta: undefined },
      { status: 'passed', p0: undefined, delta: undefined },
    ]);
    expect(model.latest).toMatchObject({ status: 'rework', p0Count: 3, p0Delta: undefined });
  });

  it('preserves explicit P0 and blocking levels on text-only PASS notices across rounds', () => {
    const model = buildTaskPairProgression([
      entry('1', { verb: 'WORKING', toStatus: 'working' }),
      entry('2', { verb: 'REWORK', toStatus: 'rework', noticeText: 'Audited pair rework status=rework blocking=P1 p0=4' }),
      entry('3', { verb: 'PASS', toStatus: 'passed', noticeText: 'Audited pair PASS status=passed blocking=P1 p0=2' }),
      entry('4', { verb: 'REWORK', toStatus: 'rework', noticeText: 'Audited pair rework status=rework blocking=P0 p0=1' }),
      entry('5', { verb: 'PASS', toStatus: 'passed', noticeText: 'Audited pair PASS status=passed p0=0' }),
    ], tEn);

    expect(model.trail.map((item) => (
      item.kind === 'ellipsis'
        ? '…'
        : { status: item.step.status, p0: item.step.p0Count, delta: item.step.p0Delta }
    ))).toEqual([
      '…',
      { status: 'rework', p0: 4, delta: undefined },
      { status: 'passed', p0: 2, delta: -2 },
      { status: 'rework', p0: 1, delta: -1 },
    ]);
    expect(model.latest).toMatchObject({ status: 'passed', p0Count: 0, p0Delta: -1 });

    // Non-P0 blocking text-only PASS without explicit p0= must not fabricate P0:0
    const nonP0NoCount = buildTaskPairProgression([
      entry('1', { verb: 'REWORK', toStatus: 'rework', noticeText: 'Audited pair rework status=rework blocking=P1 p0=3' }),
      entry('2', { verb: 'PASS', toStatus: 'passed', noticeText: 'Audited pair PASS status=passed blocking=P1' }),
    ], tEn);
    expect(nonP0NoCount.latest).toMatchObject({ status: 'passed', p0Count: undefined, p0Delta: undefined });
  });

  it('keeps PAUSE as a distinct key milestone across rework without turning PAUSE or RESUME into fake P0 verdicts', () => {
    const pausedLatest = buildTaskPairProgression([
      entry('1', { verb: 'WORKING', toStatus: 'working' }),
      entry('2', { verb: 'READY_FOR_AUDIT', toStatus: 'in_audit' }),
      entry('3', { verb: 'REWORK', toStatus: 'rework', round: 1, severityCounts: { P0: 5, P1: 0, P2: 0, P3: 0, P4: 0 } }),
      entry('4', {
        verb: 'PAUSE',
        fromStatus: 'rework',
        toStatus: 'rework',
        effect: 'scheduled',
        severityCounts: { P0: 5, P1: 0, P2: 0, P3: 0, P4: 0 },
        scheduling: { epoch: 1, manual: true, resumePending: false, dependsOn: [] },
      }),
    ], tEn);
    expect(pausedLatest.trail.map((item) => (
      item.kind === 'ellipsis' ? '…' : { label: item.step.label, p0: item.step.p0Count, delta: item.step.p0Delta }
    ))).toEqual([
      '…',
      { label: 'Rework', p0: 5, delta: undefined },
    ]);
    expect(pausedLatest.latest).toMatchObject({
      label: 'Paused',
      badgeClass: 'paused',
      isPaused: true,
      p0Count: undefined,
      p0Delta: undefined,
    });

    const resumedLatest = buildTaskPairProgression([
      entry('1', { verb: 'WORKING', toStatus: 'working' }),
      entry('2', { verb: 'REWORK', toStatus: 'rework', round: 1, severityCounts: { P0: 5, P1: 0, P2: 0, P3: 0, P4: 0 } }),
      entry('3', {
        verb: 'PAUSE',
        fromStatus: 'rework',
        toStatus: 'rework',
        effect: 'scheduled',
        severityCounts: { P0: 5, P1: 0, P2: 0, P3: 0, P4: 0 },
        scheduling: { epoch: 1, manual: true, resumePending: false, dependsOn: ['tsk_dep'] },
      }),
      entry('4', {
        verb: 'RESUME',
        fromStatus: 'rework',
        toStatus: 'rework',
        effect: 'recorded',
        severityCounts: { P0: 5, P1: 0, P2: 0, P3: 0, P4: 0 },
        scheduling: { epoch: 2, manual: false, resumePending: true, dependsOn: [] },
      }),
    ], tEn);
    expect(resumedLatest.trail.map((item) => (
      item.kind === 'ellipsis' ? '…' : { label: item.step.label, p0: item.step.p0Count, delta: item.step.p0Delta }
    ))).toEqual([
      '…',
      { label: 'Rework', p0: 5, delta: undefined },
      { label: 'Paused', p0: undefined, delta: undefined },
    ]);
    expect(resumedLatest.latest).toMatchObject({
      label: 'Rework',
      badgeClass: 'rework',
      isPaused: false,
      p0Count: undefined,
      p0Delta: undefined,
    });

    const roundTwoAfterPause = buildTaskPairProgression([
      entry('1', { verb: 'READY_FOR_AUDIT', toStatus: 'in_audit' }),
      entry('2', { verb: 'REWORK', toStatus: 'rework', round: 1, severityCounts: { P0: 5, P1: 0, P2: 0, P3: 0, P4: 0 } }),
      entry('3', {
        verb: 'PAUSE',
        fromStatus: 'in_audit',
        toStatus: 'in_audit',
        effect: 'scheduled',
        severityCounts: { P0: 5, P1: 0, P2: 0, P3: 0, P4: 0 },
        scheduling: { epoch: 1, manual: true, resumePending: false, dependsOn: [] },
      }),
      entry('4', {
        verb: 'RESUME',
        fromStatus: 'in_audit',
        toStatus: 'in_audit',
        effect: 'recorded',
        scheduling: { epoch: 2, manual: false, resumePending: false, dependsOn: [] },
      }),
      entry('5', { verb: 'REWORK', toStatus: 'rework', round: 2, severityCounts: { P0: 2, P1: 0, P2: 0, P3: 0, P4: 0 } }),
      entry('6', { verb: 'PASS', toStatus: 'passed', noticeText: 'Audited pair PASS status=passed p0=0' }),
    ], tEn);
    expect(roundTwoAfterPause.trail.map((item) => (
      item.kind === 'ellipsis' ? '…' : { label: item.step.label, p0: item.step.p0Count, delta: item.step.p0Delta }
    ))).toEqual([
      '…',
      { label: 'Rework', p0: 5, delta: undefined },
      { label: 'Paused', p0: undefined, delta: undefined },
      { label: 'Rework', p0: 2, delta: -3 },
    ]);
    expect(roundTwoAfterPause.latest).toMatchObject({ label: 'Audit passed', p0Count: 0, p0Delta: -2 });
  });

  it('extracts P0 and blocking from real two-line buildPassDoneNoticeMessage notices parsed by parseTaskPairNotification', () => {
    const basePair: TaskPairState = {
      taskId: 'tsk_real_pass',
      project: 'imcodes',
      title: 'Real two-line PASS notice',
      brief: 'Previous verdict: REWORK (p0=99 p1=0 p2=0 p3=0 p4=0).',
      executor: 'deck_exec',
      auditor: 'deck_aud',
      brain: 'deck_brain',
      status: 'passed',
      round: 2,
      blocking: ['P1'],
      createdAt: 1,
      updatedAt: 2,
      lastVerdict: {
        verdict: 'PASS',
        verb: 'PASS',
        round: 2,
        counts: { P0: 2, P1: 0, P2: 0, P3: 0, P4: 0 },
        judgement: 'consistent',
        recordedAt: 2,
      },
    };
    const rawNotice = buildPassDoneNoticeMessage(basePair);
    const parsedPass = parseTaskPairNotification(rawNotice);
    expect(parsedPass).toBeDefined();
    expect(parsedPass!.payload.severityCounts).toBeUndefined();

    const model = buildTaskPairProgression([
      entry('1', { verb: 'WORKING', toStatus: 'working' }),
      entry('2', { verb: 'REWORK', toStatus: 'rework', round: 1, severityCounts: { P0: 4, P1: 1, P2: 0, P3: 0, P4: 0 } }),
      { eventId: '3', payload: parsedPass!.payload, ts: 1_700_000_000_100 },
      entry('4', { verb: 'REWORK', toStatus: 'rework', round: 2, severityCounts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 } }),
    ], tEn);

    expect(model.trail.map((item) => (
      item.kind === 'ellipsis' ? '…' : { status: item.step.status, p0: item.step.p0Count, delta: item.step.p0Delta }
    ))).toEqual([
      '…',
      { status: 'rework', p0: 4, delta: undefined },
      { status: 'passed', p0: 2, delta: -2 },
    ]);
    expect(model.latest).toMatchObject({ status: 'rework', p0Count: 1, p0Delta: -1 });

    // Body prose on lines 3+ (e.g. "Previous verdict: ... p0=99") must never leak into line 1-2 parsing
    const bodyNoisePass = parseTaskPairNotification(
      '[IM.codes task tsk_noise "Noise"]\nAudited pair passed: executor deck_exec.\nAuditor deck_aud verdict: PASS (blocking=P1).\nPrevious verdict: REWORK (p0=99 p1=0 p2=0 p3=0 p4=0).',
    );
    expect(bodyNoisePass).toBeDefined();
    const noiseModel = buildTaskPairProgression([
      entry('1', { verb: 'REWORK', toStatus: 'rework', round: 1, severityCounts: { P0: 4, P1: 0, P2: 0, P3: 0, P4: 0 } }),
      { eventId: '2', payload: bodyNoisePass!.payload, ts: 1_700_000_000_200 },
    ], tEn);
    expect(noiseModel.latest).toMatchObject({ status: 'passed', p0Count: undefined, p0Delta: undefined });
  });
});

describe('resolveTaskPairMergedReworkCount', () => {
  it('ignores held/inconsistent/unusual REWORK events, deduplicates identical eventIds, and preserves round across PAUSE/RESUME and NEXT_ROUND', () => {
    expect(isAppliedReworkTimelineEvent({ verb: 'rework', effect: 'verdict', toStatus: 'rework' })).toBe(true);
    expect(resolveTaskPairMergedReworkCount([
      entry('1', { verb: 'READY_FOR_AUDIT', toStatus: 'in_audit', round: 1, deliveryRound: 1 }),
      entry('2', { verb: 'REWORK', effect: 'verdict_held', verdictJudgement: 'missing_severity', toStatus: 'in_audit', round: 1 }),
      entry('3', { verb: 'REWORK', effect: 'recorded', toStatus: 'rework', unusual: true }),
    ])).toBe(0);

    expect(resolveTaskPairMergedReworkCount([
      entry('rw-1', { verb: 'REWORK', effect: 'verdict', toStatus: 'rework', round: 1, deliveryRound: 1 }),
      entry('rw-1', { verb: 'REWORK', effect: 'verdict', toStatus: 'rework', round: 1, deliveryRound: 1 }),
      entry('p-1', { verb: 'PAUSE', effect: 'scheduled' }),
      entry('r-1', { verb: 'RESUME', effect: 'recorded' }),
    ])).toBe(1);

    expect(resolveTaskPairMergedReworkCount([
      entry('nr-1', { verb: 'NEXT_ROUND', toStatus: 'working', round: 1, deliveryRound: 2 }),
      entry('p-2', { verb: 'PAUSE', effect: 'scheduled' }),
    ])).toBe(0);

    expect(resolveTaskPairMergedReworkCount([
      entry('nr-2', { verb: 'NEXT_ROUND', toStatus: 'working', round: 2, deliveryRound: 2 }),
    ])).toBe(1);

    // Text-only REWORK parsed via parseTaskPairNotification counts as R1 when unmatched by structured events
    const textRework = parseTaskPairNotification('[IM.codes task tsk_a "A"]\nREWORK round=1');
    const textWorking = parseTaskPairNotification('[IM.codes task tsk_a "A"]\nWORKING status=working');
    expect(textRework).toBeDefined();
    expect(textWorking).toBeDefined();
    expect(resolveTaskPairMergedReworkCount([{ eventId: 'text-1', payload: textRework!.payload }])).toBe(1);
    expect(resolveTaskPairMergedReworkCount([
      { eventId: 'text-1', payload: textRework!.payload },
      { eventId: 'text-2', payload: textWorking!.payload },
    ])).toBe(1);

    // Same round text echo + structured held verdict stays R0; same round text echo + structured applied counts once (R1)
    expect(resolveTaskPairMergedReworkCount([
      { eventId: 'text-1', payload: textRework!.payload },
      entry('held-1', { verb: 'REWORK', effect: 'verdict_held', verdictJudgement: 'missing_severity', toStatus: 'in_audit', round: 1 }),
    ])).toBe(0);
    expect(resolveTaskPairMergedReworkCount([
      entry('held-1', { verb: 'REWORK', effect: 'verdict_held', verdictJudgement: 'missing_severity', toStatus: 'in_audit', round: 1 }),
      { eventId: 'text-1', payload: textRework!.payload },
    ])).toBe(0);
    expect(resolveTaskPairMergedReworkCount([
      { eventId: 'text-1', payload: textRework!.payload },
      entry('app-1', { verb: 'REWORK', effect: 'verdict', verdictJudgement: 'consistent', toStatus: 'rework', round: 1 }),
    ])).toBe(1);
    // Structured recorded/unusual REWORK without rawText stays R0
    expect(resolveTaskPairMergedReworkCount([
      entry('rec-1', { verb: 'REWORK', effect: 'recorded', toStatus: 'rework', unusual: true }),
    ])).toBe(0);

    // Truncated deliveryRound > 1 window: text REWORK omits deliveryRound, structured held REWORK has deliveryRound=2 & round=2
    const textReworkR2 = parseTaskPairNotification('[IM.codes task tsk_a "A"]\nREWORK round=2')!;
    const textReworkNoRound = parseTaskPairNotification('[IM.codes task tsk_a "A"]\nREWORK')!;
    const heldR2 = entry('held-r2', {
      verb: 'REWORK',
      effect: 'verdict_held',
      verdictJudgement: 'missing_severity',
      toStatus: 'in_audit',
      round: 2,
      deliveryRound: 2,
    });
    expect(resolveTaskPairMergedReworkCount([{ eventId: 't-r2-1', payload: textReworkR2.payload }, heldR2])).toBe(0);
    expect(resolveTaskPairMergedReworkCount([heldR2, { eventId: 't-r2-2', payload: textReworkR2.payload }])).toBe(0);
    expect(resolveTaskPairMergedReworkCount([{ eventId: 't-nr-1', payload: textReworkNoRound.payload }, heldR2])).toBe(0);
    expect(resolveTaskPairMergedReworkCount([heldR2, { eventId: 't-nr-2', payload: textReworkNoRound.payload }])).toBe(0);

    // Applied echo at deliveryRound=2 counts once (R1), and independent round 1 + round 2 reworks both count (R2)
    const appliedR2 = entry('app-r2', {
      verb: 'REWORK',
      effect: 'verdict',
      verdictJudgement: 'consistent',
      toStatus: 'rework',
      round: 2,
      deliveryRound: 2,
    });
    expect(resolveTaskPairMergedReworkCount([{ eventId: 't-r2-3', payload: textReworkR2.payload }, appliedR2])).toBe(1);
    expect(resolveTaskPairMergedReworkCount([
      entry('app-r1', { verb: 'REWORK', effect: 'verdict', verdictJudgement: 'consistent', toStatus: 'rework', round: 1, deliveryRound: 1 }),
      entry('wk-1', { verb: 'WORKING', toStatus: 'working', round: 1, deliveryRound: 1 }),
      entry('nr-2', { verb: 'NEXT_ROUND', toStatus: 'working', round: 1, deliveryRound: 2 }),
      { eventId: 't-r2-4', payload: textReworkR2.payload },
      appliedR2,
    ])).toBe(2);
  });
});
