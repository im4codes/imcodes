import { describe, expect, it } from 'vitest';
import { isTaskPairAggregateId, TASK_PAIR_AGGREGATE_NOTICE_ID, TASK_PAIR_NOTICE_VERB, type TaskPairState } from '../../shared/task-pair.js';
import {
  buildAggregatedBrainNoticeMessage,
  buildBrainHeartbeatMessage,
  buildBrainLineDigestMessage,
  buildDiskPressureMessage,
  buildDoneReminderMessage,
  buildExecutorPairBrief,
  buildNextRoundNoticeMessage,
  buildPassDoneNoticeMessage,
  buildReworkNoticeMessage,
} from '../../src/daemon/task-pairs/messages.js';
import { normalizeTaskPairAuditDetails, parseTaskPairAuditDetails, parseTaskPairNotification, taskPairNotificationKey } from '../../shared/task-pair-notification.js';

describe('task-pair notification thinking metadata', () => {
  it('extracts labelled auditor findings without reducing them to severity counts', () => {
    const parsed = parseTaskPairNotification(
      '[IM.codes task tsk_findings "Audit details"]\n'
        + 'Audited pair REWORK status=rework verdict=consistent p0=1\n'
        + '[P0] stale ownership is accepted after restart\n'
        + 'Invariant: an old owner must not be treated as live\n'
        + 'Location: src/daemon/session-resource-registry.ts:532\n'
        + 'Evidence: restart reproduced session_resource_owner_conflict on 211\n'
        + 'Proposal: include the tmux server lifetime in the handle\n'
        + 'Trade-offs: preserve rejection of a truly live foreign pane\n'
        + 'Validation: focused causal test fails on base and passes on head',
    );
    expect(parsed?.payload.auditDetails).toMatchObject({
      findings: [{ severity: 'P0', summary: 'stale ownership is accepted after restart', invariant: 'an old owner must not be treated as live', location: 'src/daemon/session-resource-registry.ts:532', evidence: expect.stringContaining('211'), proposal: expect.stringContaining('server lifetime'), tradeoffs: expect.stringContaining('foreign pane') }],
      validation: expect.stringContaining('fails on base'),
    });
  });

  it('normalizes structured and legacy aliases, while leaving missing details absent', () => {
    expect(normalizeTaskPairAuditDetails({ auditFindings: [{ severity: 'P1', evidence: 'repro' }], validationSummary: '2 tests passed' })).toEqual({ findings: [{ severity: 'P1', evidence: 'repro' }], validation: '2 tests passed' });
    expect(normalizeTaskPairAuditDetails({ auditDetails: { validationSummary: 'replayed validation' }, blockedNote: 'waiting for the exact head' })).toEqual({ validation: 'replayed validation', reason: 'waiting for the exact head' });
    expect(parseTaskPairAuditDetails('Audited pair PASS status=passed p0=0')).toBeUndefined();
  });

  it('accepts common violation, file/function, why, and markdown-bold labels', () => {
    expect(parseTaskPairAuditDetails(
      '[P1] stale audit projection\n'
      + '**Violation of invariant:** replay must retain the latest finding\n'
      + 'File/function: web/src/components/TaskPairEventChip.tsx:100\n'
      + 'Evidence / reproduction: reload history\n'
      + 'Suggested solution: keep the structured projection\n'
      + 'Why: the old payload only carried counts',
    )).toMatchObject({
      findings: [{ invariant: 'replay must retain the latest finding', location: 'web/src/components/TaskPairEventChip.tsx:100', evidence: 'reload history', proposal: 'keep the structured projection' }],
      reason: 'the old payload only carried counts',
    });
  });

  it('parses Chinese rework notices with bold tags, prefixes, and continuation summaries', () => {
    const parsed = parseTaskPairAuditDetails(
      '第二轮仍REWORK：**[P0] 验收4未闭合**。21项API结果不等于新增列表、双按钮及异人审批开始的正式页面验证；多租户证据也未覆盖。\n\n'
      + '已给出窄补验方案及报告更正项。已有API结果保留，不要求重跑无关套件。',
    );
    expect(parsed?.findings).toHaveLength(1);
    expect(parsed?.findings?.[0]).toMatchObject({
      severity: 'P0',
      summary: '验收4未闭合。21项API结果不等于新增列表、双按钮及异人审批开始的正式页面验证；多租户证据也未覆盖。',
    });
    expect(parsed?.summary).toContain('已给出窄补验方案');
  });

  it('parses Chinese reason labels and unlabelled rework prose', () => {
    expect(parseTaskPairAuditDetails(
      '返工原因: 接单后的费用审批入口缺失，且异人审批未覆盖',
    )).toMatchObject({
      reason: '接单后的费用审批入口缺失，且异人审批未覆盖',
    });

    expect(parseTaskPairAuditDetails(
      '接单后的费用审批入口缺失，需要补充入口及相应权限检查。',
    )).toMatchObject({
      summary: '接单后的费用审批入口缺失，需要补充入口及相应权限检查。',
    });
  });

  it('keeps thinking levels from marker attributes when the assistant body has no prose fields', () => {
    const parsed = parseTaskPairNotification(
      '[IM.codes task tsk_attrs "Thinking attrs"]\n'
        + '<!-- IMCODES_TASK DISPATCH tsk_attrs executor=deck_exec auditor=deck_aud executorthinking=high auditorthinking=medium -->',
    );
    expect(parsed?.payload).toMatchObject({
      executor: 'deck_exec',
      auditor: 'deck_aud',
      executorThinking: 'high',
      auditorThinking: 'medium',
    });
  });

  it('leaves missing thinking unset for old notices instead of inventing a level', () => {
    const parsed = parseTaskPairNotification(
      '[IM.codes task tsk_legacy "Legacy"]\n'
        + '<!-- IMCODES_TASK DISPATCH tsk_legacy executor=deck_exec auditor=deck_aud -->',
    );
    expect(parsed?.payload).not.toHaveProperty('executorThinking');
    expect(parsed?.payload).not.toHaveProperty('auditorThinking');
  });

  it('projects cancellation provenance for daemon notices and keeps missing reasons explicit', () => {
    const parsed = parseTaskPairNotification(
      '[IM.codes task tsk_cancel "Handoff context"] status=cancelled CANCEL reason="user stopped after review" executor=deck_exec auditor=deck_aud',
    );
    expect(parsed?.payload).toMatchObject({
      verb: 'CANCEL', toStatus: 'cancelled', cancelActor: 'daemon', cancelSource: 'daemon',
      cancelReason: 'user stopped after review', executor: 'deck_exec', auditor: 'deck_aud',
    });
    const old = parseTaskPairNotification('[IM.codes task tsk_old] CANCEL status=cancelled');
    expect(old?.payload).toMatchObject({ verb: 'CANCEL', toStatus: 'cancelled', cancelActor: 'daemon', cancelSource: 'daemon' });
    expect(old?.payload).not.toHaveProperty('cancelReason');
  });
});

describe('task-pair text notices never guess a lifecycle status from body words', () => {
  function pairOf(extra: Partial<TaskPairState>): TaskPairState {
    return {
      taskId: 'tsk_none', title: 'Urgent fix', brain: 'deck_p_brain', executor: 'deck_sub_x', auditor: 'none',
      status: 'working', round: 0, flags: [], flagSides: {}, blocking: ['P0'], brief: 'Fix the bug.\nAcceptance: tests PASS.',
      ...extra,
    } as unknown as TaskPairState;
  }

  it('shows the dispatched brief of an auditor=none pair as a neutral notice, not "passed"', () => {
    const parsed = parseTaskPairNotification(buildExecutorPairBrief(pairOf({})));
    expect(parsed?.payload.verb).toBe(TASK_PAIR_NOTICE_VERB);
    expect(parsed?.payload.toStatus).toBeUndefined();
    // The brief quotes the whole PASS/REWORK/DONE/QUEUE contract; none of it is a status.
  });

  it('shows briefs and reminders of an audited pair as neutral notices too', () => {
    const audited = pairOf({ auditor: 'deck_sub_aud' });
    for (const text of [buildExecutorPairBrief(audited), buildDoneReminderMessage(audited), buildReworkNoticeMessage(audited, { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 }), buildNextRoundNoticeMessage(audited)]) {
      const parsed = parseTaskPairNotification(text);
      expect(parsed?.payload.toStatus).toBeUndefined();
    }
  });

  it('keeps the explicit lifecycle statements: status field, leading verb, Audited-pair summary, queue dispatch', () => {
    expect(parseTaskPairNotification('[IM.codes task tsk_a "A"]\nPASS recorded, status passed.')?.payload).toMatchObject({ verb: 'PASS', toStatus: 'passed' });
    expect(parseTaskPairNotification('[IM.codes task tsk_a "A"]\nDISPATCH executor=deck_exec')?.payload).toMatchObject({ verb: 'DISPATCH', toStatus: 'working' });
    expect(parseTaskPairNotification('[IM.codes task tsk_a "A"]\nQUEUE status queued.')?.payload).toMatchObject({ verb: 'QUEUE', toStatus: 'queued' });
    expect(parseTaskPairNotification('[IM.codes task tsk_a "A"]\nAudited pair done: executor deck_exec.')?.payload).toMatchObject({ verb: 'DONE', toStatus: 'done' });
    expect(parseTaskPairNotification(buildPassDoneNoticeMessage(pairOf({ auditor: 'deck_sub_aud', status: 'passed', passRound: 0 })))?.payload).toMatchObject({ verb: 'PASS', toStatus: 'passed' });
    expect(parseTaskPairNotification('[IM.codes task tsk_a "A"] dispatched from the queue: executor deck_exec.')?.payload).toMatchObject({ verb: 'DISPATCH', toStatus: 'working' });
  });

  it('does not treat prose that merely starts with a lifecycle word as a status', () => {
    expect(parseTaskPairNotification('[IM.codes task tsk_a "A"]\nDONE without a PASS is not complete. executor deck_x.')?.payload.toStatus).toBeUndefined();
    expect(parseTaskPairNotification('[IM.codes task tsk_a "A"]\nPASS is required before DONE. auditor deck_y.')?.payload.toStatus).toBeUndefined();
  });

  it('never reads the brief Brain or the user wrote (embedded verbatim) for a lifecycle: verb lists, bare verbs, status lines, queue phrase', () => {
    const briefs = [
      'Verbs:\n- PASS\n- REWORK\n- DONE\nfoo',
      'Steps\n* Working\nnext',
      'Fix it.\n\nCANCEL\n\nexecutor=x',
      'Fix.\nDONE\nstatus x\nmore',
      'PASS\nstatus passed',
      'Fix.\nstatus: done\nstatus passed\ndispatched from the queue: executor x',
      'DISPATCH executor=x\nQUEUE status queued',
      'Audited pair passed: executor deck_x.',
    ];
    for (const auditor of ['none', 'deck_sub_aud']) {
      for (const brief of briefs) {
        const parsed = parseTaskPairNotification(buildExecutorPairBrief(pairOf({ auditor, brief })));
        expect(parsed?.payload.verb, brief).toBe(TASK_PAIR_NOTICE_VERB);
        expect(parsed?.payload.toStatus, brief).toBeUndefined();
      }
    }
  });

  it('a lifecycle statement on the lead line still counts, wherever the header sits', () => {
    expect(parseTaskPairNotification('[IM.codes task tsk_a "A"]\nPASS recorded, status passed.\nDONE\nstatus working')?.payload).toMatchObject({ verb: 'PASS', toStatus: 'passed' });
    expect(parseTaskPairNotification('[IM.codes task tsk_a "A"]\n\n  DISPATCH executor=deck_x\nPASS')?.payload).toMatchObject({ verb: 'DISPATCH', toStatus: 'working' });
    expect(parseTaskPairNotification('[IM.codes task tsk_a "A"] status=done CANCEL\nPASS status passed')?.payload.toStatus).toBe('done');
  });
});

describe('multi-pair aggregate Brain digest notices', () => {
  const samplePairA = {
    taskId: 'tsk_alpha',
    title: 'Fix login retry',
    brain: 'deck_proj_brain',
    executor: 'deck_sub_exec_a',
    auditor: 'deck_sub_aud_a',
    status: 'awaiting_brain_decision',
    flags: ['needs_input'],
    flagSides: { needs_input: 'executor' },
    round: 1,
    blocking: ['P0'],
    previousAuditors: [],
    capCounts: {},
    capRound: 1,
    createdAt: 1,
    updatedAt: 1,
  } as unknown as TaskPairState;

  const samplePairB = {
    ...samplePairA,
    taskId: 'tsk_beta',
    title: 'Fix logout flow',
    executor: 'deck_sub_exec_b',
    auditor: 'deck_sub_aud_b',
    status: 'passed',
    flags: [],
  } as unknown as TaskPairState;

  it('parses [IM.codes task pairs] digests as aggregate notices without leaking bullet roles or status', () => {
    const lineDigest = buildBrainLineDigestMessage('decision-pending', [
      { pair: samplePairA, text: 'Decision needed on schema.' },
      { pair: samplePairB, text: 'Decision needed on migration.' },
    ]);
    const aggNotice = buildAggregatedBrainNoticeMessage([
      { pair: samplePairA, flag: 'needs_input', detail: 'Needs clarification' },
      { pair: samplePairB, flag: 'blocked', detail: 'Blocked on upstream' },
    ]);
    const heartbeat = buildBrainHeartbeatMessage([samplePairA, samplePairB]);
    const disk = buildDiskPressureMessage({
      level: 'low',
      freeBeforeBytes: 10 * 1024 ** 3,
      freeAfterBytes: 15 * 1024 ** 3,
      totalBytes: 100 * 1024 ** 3,
      strippedPairs: 2,
    });

    for (const raw of [lineDigest, aggNotice, heartbeat, disk]) {
      const parsed = parseTaskPairNotification(raw);
      expect(parsed, raw).toBeTruthy();
      expect(parsed?.taskId).toBe(TASK_PAIR_AGGREGATE_NOTICE_ID);
      expect(parsed?.payload).toMatchObject({
        taskId: TASK_PAIR_AGGREGATE_NOTICE_ID,
        aggregate: true,
        verb: TASK_PAIR_NOTICE_VERB,
      });
      expect(parsed?.payload.taskId).not.toBe('pairs');
      expect(parsed?.payload).not.toHaveProperty('executor');
      expect(parsed?.payload).not.toHaveProperty('auditor');
      expect(parsed?.payload).not.toHaveProperty('toStatus');
      expect(parsed?.payload).not.toHaveProperty('round');
      expect(taskPairNotificationKey(parsed!.payload)).toBeUndefined();
    }
  });

  it('guards synthetic aggregate IDs and leaves prose/fenced mentions unparsed while preserving single-pair headers', () => {
    expect(isTaskPairAggregateId('__aggregate__')).toBe(true);
    expect(isTaskPairAggregateId('__workspace_kept')).toBe(true);
    expect(isTaskPairAggregateId('__custom_digest')).toBe(true);
    expect(isTaskPairAggregateId('pairs')).toBe(true);
    expect(isTaskPairAggregateId('PAIRS')).toBe(true);
    expect(isTaskPairAggregateId('tsk_abc123')).toBe(false);

    expect(parseTaskPairNotification('Mid paragraph [IM.codes task pairs] 2 pairs reported decision-pending:')).toBeUndefined();
    expect(parseTaskPairNotification('```text\n[IM.codes task pairs] 2 pairs reported decision-pending:\n```')).toBeUndefined();
    expect(parseTaskPairNotification('[IM.codes task pairs]\n```code\nfoo\n```')).toBeUndefined();
    expect(parseTaskPairNotification('[IM.codes task pairs]   ')).toBeUndefined();

    const single = parseTaskPairNotification('[IM.codes task tsk_abc "Real title"]\nPASS status=passed executor=deck_exec auditor=deck_aud');
    expect(single?.taskId).toBe('tsk_abc');
    expect(single?.payload).toMatchObject({
      taskId: 'tsk_abc',
      title: 'Real title',
      toStatus: 'passed',
      executor: 'deck_exec',
      auditor: 'deck_aud',
    });
    expect(single?.payload).not.toHaveProperty('aggregate');
  });

  it('excludes PAUSE and RESUME scheduling projections from lifecycle correlation keys even when carrying toStatus', () => {
    expect(taskPairNotificationKey({ taskId: 'tsk_abc', verb: 'READY_FOR_AUDIT', toStatus: 'in_audit' })).toBe('tsk_abc\u0000in_audit');
    expect(taskPairNotificationKey({ taskId: 'tsk_abc', verb: 'REWORK', toStatus: 'rework' })).toBe('tsk_abc\u0000rework');
    expect(taskPairNotificationKey({ taskId: 'tsk_abc', verb: 'PAUSE', toStatus: 'in_audit' })).toBeUndefined();
    expect(taskPairNotificationKey({ taskId: 'tsk_abc', verb: 'RESUME', toStatus: 'in_audit' })).toBeUndefined();
    expect(taskPairNotificationKey({ taskId: 'tsk_abc', verb: 'pause', toStatus: 'rework' })).toBeUndefined();
    expect(taskPairNotificationKey({ taskId: 'tsk_abc', verb: 'resume', toStatus: 'rework' })).toBeUndefined();
  });

  it('parses numbered, heading, indexed, fullwidth, parenthesized, and bare findings while mapping Recommendation/Fix/修复建议 and guarding false positives', () => {
    const details = parseTaskPairAuditDetails([
      'Summary: Pass rate 100% under P0 budget constraint and P5 note.',
      '1. [P0] Numbered bracketed defect',
      'Location: shared/task-pair-notification.ts:110',
      'Recommendation: Handle numbered list prefixes.',
      '### [P1-2] Heading indexed issue',
      'Fix: Strip heading and index suffix.',
      '- 【P2】 Fullwidth bracket issue',
      '修复建议: 兼容中文全角标签和修复建议字段。',
      '- (P3) Parenthesized issue',
      'Proposal: Normalize ASCII parentheses.',
      '- （P4） Fullwidth parenthesized issue',
      'Proposal: Normalize fullwidth parentheses.',
      'P0-1: Bare indexed issue',
      'Proposal: Parse bare P0-N prefixes.',
    ].join('\n'));

    expect(details?.findings).toHaveLength(6);
    expect(details?.findings.map((f) => ({ severity: f.severity, summary: f.summary, proposal: f.proposal }))).toEqual([
      { severity: 'P0', summary: 'Numbered bracketed defect', proposal: 'Handle numbered list prefixes.' },
      { severity: 'P1', summary: 'Heading indexed issue', proposal: 'Strip heading and index suffix.' },
      { severity: 'P2', summary: 'Fullwidth bracket issue', proposal: '兼容中文全角标签和修复建议字段。' },
      { severity: 'P3', summary: 'Parenthesized issue', proposal: 'Normalize ASCII parentheses.' },
      { severity: 'P4', summary: 'Fullwidth parenthesized issue', proposal: 'Normalize fullwidth parentheses.' },
      { severity: 'P0', summary: 'Bare indexed issue', proposal: 'Parse bare P0-N prefixes.' },
    ]);
    expect(details?.findings[0]?.location).toBe('shared/task-pair-notification.ts:110');

    const nonFindingOnly = parseTaskPairAuditDetails('Pass rate 100% under P0 budget constraint and P5 note.');
    expect(nonFindingOnly?.findings ?? []).toEqual([]);
  });

  it('skips tagged items inside Validation/Tests/Next steps sections and resumes at Findings/Issues while preserving summaries', () => {
    for (const block of [
      'Validation:\n- (P0) Existing login smoke passed',
      'Tests:\n### 【P0-1】 Existing login smoke passed',
      'Next steps:\n1. [P0-1] Schedule follow-up coverage',
      '## Validation\n- (P0) Existing login smoke passed\n\n### Tests\n### 【P0-1】 Smoke passed\n\n## Next steps\n1. [P0-1] Schedule follow-up',
    ]) {
      const parsed = parseTaskPairAuditDetails(block);
      expect(parsed?.findings ?? []).toEqual([]);
    }

    const interleaved = parseTaskPairAuditDetails([
      '- [P1] Prior finding before validation',
      'Location: shared/task-pair-notification.ts:10',
      'Proposal: Keep pre-validation finding.',
      'Validation:',
      '- (P0) Existing login smoke passed',
      'Tests:',
      '### 【P0-1】 Existing login smoke passed',
      'Next steps:',
      '1. [P0-1] Schedule follow-up coverage',
      '## Findings',
      '1. [P0-2] Defect after Findings heading',
      'Proposal: Restore finding parsing.',
      'Issues:',
      '- (P2-1) Issue after Issues header',
      'Proposal: Restore finding parsing under Issues.',
    ].join('\n'));

    expect(interleaved?.findings.map((f) => ({ severity: f.severity, summary: f.summary }))).toEqual([
      { severity: 'P1', summary: 'Prior finding before validation' },
      { severity: 'P0', summary: 'Defect after Findings heading' },
      { severity: 'P2', summary: 'Issue after Issues header' },
    ]);
    expect(interleaved?.validation).toContain('Existing login smoke passed');
    expect(interleaved?.nextStep).toContain('Schedule follow-up coverage');
  });

  it('rejects delimiterless numeric suffixes like [P42] and (P01) while preserving [P0-1] and 【P0 #2】', () => {
    const parsed = parseTaskPairAuditDetails([
      '[P42] Imported priority level',
      '(P01) Numeric code label',
      '【P42】 Fullwidth glued digits',
      '（P01） Fullwidth paren glued digits',
      'P42: Bare glued digits',
      '1. [P42] Numbered glued digits',
      '- (P01) Bullet glued digits',
      '- [P5] Out of range level',
      '- [P42-1] Invalid base level',
      '- [P0-1] Valid dashed finding',
      '- 【P1 #2】 Valid hash-indexed finding',
    ].join('\n'));

    expect(parsed?.findings.map((f) => ({ severity: f.severity, summary: f.summary }))).toEqual([
      { severity: 'P0', summary: 'Valid dashed finding' },
      { severity: 'P1', summary: 'Valid hash-indexed finding' },
    ]);
  });

  it('keeps explicit findings after single-line Validation/Tests/Next steps summaries while preserving summary lines', () => {
    for (const [labelLine, expectedField] of [
      ['Validation: 12 tests passed.', 'validation'],
      ['Tests: 83/83 passed.', 'validation'],
      ['Next steps: deploy after timeout fix.', 'nextStep'],
    ] as const) {
      const parsed = parseTaskPairAuditDetails([
        labelLine,
        '',
        '- [P0] Incorrect timeout handling',
        'Evidence: timeout=0 wraps immediately.',
        'Proposal: Require positive timeout.',
      ].join('\n'));
      expect(parsed?.findings).toHaveLength(1);
      expect(parsed?.findings[0]).toMatchObject({
        severity: 'P0',
        summary: 'Incorrect timeout handling',
        proposal: 'Require positive timeout.',
      });
      expect(parsed?.[expectedField]).toBeDefined();
    }
  });

  it('ignores indented sub-items under inline Validation/Tests/Next steps lead-ins while parsing following top-level P0 findings', () => {
    for (const [leadIn, expectedField] of [
      ['Validation: The following checks passed.', 'validation'],
      ['Tests: Ran the following checks.', 'validation'],
      ['Next steps: Track the following actions.', 'nextStep'],
    ] as const) {
      const onlyIndented = parseTaskPairAuditDetails([
        leadIn,
        '  - (P0) Existing login smoke passed',
        '  ### 【P0-1】 Nested verification heading',
      ].join('\n'));
      expect(onlyIndented?.findings ?? []).toEqual([]);
      expect(onlyIndented?.[expectedField]).toContain('Existing login smoke passed');

      const withTopLevel = parseTaskPairAuditDetails([
        leadIn,
        '  - (P0) Existing login smoke passed',
        '- [P0] Top-level defect after indented item',
        'Proposal: Resolve top-level defect.',
      ].join('\n'));
      expect(withTopLevel?.findings).toHaveLength(1);
      expect(withTopLevel?.findings[0]).toMatchObject({
        severity: 'P0',
        summary: 'Top-level defect after indented item',
        proposal: 'Resolve top-level defect.',
      });

      const blankSeparated = parseTaskPairAuditDetails([
        leadIn,
        '',
        '  - (P0) Existing login smoke passed',
        '',
        '- [P0] Top-level defect after blank lines',
        'Proposal: Resolve top-level defect.',
      ].join('\n'));
      expect(blankSeparated?.findings).toHaveLength(1);
      expect(blankSeparated?.findings[0]).toMatchObject({
        severity: 'P0',
        summary: 'Top-level defect after blank lines',
        proposal: 'Resolve top-level defect.',
      });
    }
  });
});

