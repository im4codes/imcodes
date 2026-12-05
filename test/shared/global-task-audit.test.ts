import { describe, expect, it } from 'vitest';
import {
  GLOBAL_TASK_AUDIT_SUMMARY_MAX_CHARS,
  GLOBAL_TASK_PG_NOTIFY_MAX_BYTES,
  GLOBAL_TASK_SCHEDULING_MAX_DEPS,
  GLOBAL_TASK_SCHEDULING_NOTE_MAX_CHARS,
  GLOBAL_TASK_SCHEDULING_TITLE_MAX_CHARS,
  normalizeGlobalTaskAuditSummary,
  normalizeGlobalTaskSchedulingSummary,
  serializeBoundedPgNotifyPayload,
  type GlobalTaskSummaryRow,
} from '../../shared/global-task-mode.js';
import {
  buildGlobalTaskAuditSummary,
  extractAuditFindingsFromVerdict,
} from '../../shared/task-pair-brief.js';
import { parseTaskPairAuditDetails } from '../../shared/task-pair-notification.js';
import type { TaskPairLastVerdict } from '../../shared/task-pair.js';

describe('global task structured audit summary & extraction', () => {
  it('extracts full untruncated numbered findings from fullNoticeText beyond 4000/2000 char caps', () => {
    const padding = 'A'.repeat(2300);
    const tailSentinel = 'SENTINEL_TAIL_ISSUE_4_AT_6000';
    const tailProposalSentinel = 'SENTINEL_TAIL_PROPOSAL_FIX_999';
    const fullReply = [
      'Summary: Three P0 defects and one P1 edge case remain.',
      '',
      `1. [P0] First defect (${padding})`,
      'Location: src/daemon/foo.ts:12',
      'Proposal: Fix first invariant.',
      '',
      `2. [P0] Second defect (${padding})`,
      'Location: src/daemon/bar.ts:34',
      'Proposal: Fix second invariant.',
      '',
      '3. [P1] Third minor issue without blocking',
      '位置: server/src/ws/bridge.ts:88',
      '建议: 增加向后兼容兜底。',
      '',
      `4. [P0] Fourth deep issue at end ${tailSentinel}`,
      'Location: web/src/components/GlobalTaskModeView.tsx:1600',
      `Proposal: End-to-end fix ${tailProposalSentinel}`,
    ].join('\n');

    expect(fullReply.length).toBeGreaterThan(5000);

    const verdict: TaskPairLastVerdict = {
      verb: 'REWORK',
      counts: { P0: 3, P1: 1, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 4,
      noticeText: fullReply.slice(0, 4000),
      fullNoticeText: fullReply,
    };

    const detail = extractAuditFindingsFromVerdict(verdict, ['P0']);
    expect(detail).toBeDefined();
    expect(detail!.verb).toBe('REWORK');
    expect(detail!.round).toBe(4);
    expect(detail!.blockingCount).toBe(3);
    expect(detail!.findingsCount).toBe(4);
    expect(detail!.findings).toHaveLength(4);
    expect(detail!.findings[0]!.summary.length).toBeGreaterThan(2100);
    expect(detail!.findings[2]!.blocking).toBe(false);
    expect(detail!.findings[2]!.location).toBe('server/src/ws/bridge.ts:88');
    expect(detail!.findings[2]!.proposal).toBe('增加向后兼容兜底。');
    expect(detail!.findings[3]).toMatchObject({
      index: 4,
      severity: 'P0',
      blocking: true,
      location: 'web/src/components/GlobalTaskModeView.tsx:1600',
    });
    expect(detail!.findings[3]!.summary).toContain(tailSentinel);
    expect(detail!.findings[3]!.proposal).toContain(tailProposalSentinel);
    expect(detail!.noticeText).toContain(tailProposalSentinel);

    const compact = buildGlobalTaskAuditSummary(verdict, ['P0']);
    expect(compact).toEqual({
      verb: 'REWORK',
      round: 4,
      counts: { p0: 3, p1: 1, p2: 0, p3: 0, p4: 0 },
      blocking: ['P0'],
      blockingCount: 3,
      findingsCount: 4,
      summary: 'Three P0 defects and one P1 edge case remain.',
    });
  });

  it('prefers full structuredDetails, falls back cleanly to numbered prose and PASS without findings', () => {
    const structuredVerdict: TaskPairLastVerdict = {
      verb: 'REWORK',
      counts: { P0: 1, P1: 1, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 2,
      structuredDetails: {
        summary: 'Two findings from MCP pair_verdict.',
        findings: [
          { severity: 'P0', summary: 'Primary failure', location: 'a.ts:1', proposal: 'Patch A' },
          { severity: 'P1', summary: 'Secondary note', location: 'b.ts:2', proposal: 'Patch B' },
        ],
      },
    };
    const structuredDetail = extractAuditFindingsFromVerdict(structuredVerdict, ['P0', 'P1']);
    expect(structuredDetail!.blockingCount).toBe(2);
    expect(structuredDetail!.findings.map((f) => [f.index, f.severity, f.blocking, f.proposal])).toEqual([
      [1, 'P0', true, 'Patch A'],
      [2, 'P1', true, 'Patch B'],
    ]);

    const numberedVerdict: TaskPairLastVerdict = {
      verb: 'REWORK',
      counts: { P0: 2, P1: 0, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 1,
      noticeText: '1. Missing error check\n2. Race on retry (P0)',
    };
    const numbered = extractAuditFindingsFromVerdict(numberedVerdict, ['P0']);
    expect(numbered!.findings).toHaveLength(2);
    expect(numbered!.findings[0]!.index).toBe(1);
    expect(numbered!.findings[1]).toMatchObject({ index: 2, severity: 'P0', blocking: true });

    const proseOnlyVerdict: TaskPairLastVerdict = {
      verb: 'REWORK',
      counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 3,
      noticeText: 'Unsplittable single prose paragraph explaining failure in full detail.',
    };
    const prose = extractAuditFindingsFromVerdict(proseOnlyVerdict, ['P0']);
    expect(prose!.findings).toEqual([]);
    expect(prose!.findingsCount).toBe(1);
    expect(prose!.noticeText).toBe('Unsplittable single prose paragraph explaining failure in full detail.');

    const passVerdict: TaskPairLastVerdict = {
      verb: 'PASS',
      counts: { P0: 0, P1: 0, P2: 2, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 4,
      noticeText: 'PASS cleanly with two non-blocking P2 follow-ups.',
    };
    const passSummary = buildGlobalTaskAuditSummary(passVerdict, ['P0']);
    expect(passSummary).toEqual({
      verb: 'PASS',
      round: 4,
      counts: { p0: 0, p1: 0, p2: 2, p3: 0, p4: 0 },
      blocking: ['P0'],
      blockingCount: 0,
      findingsCount: 2,
      summary: 'PASS cleanly with two non-blocking P2 follow-ups.',
    });
  });

  it('bounds compact summary <= 160 code points without splitting surrogates and stays within PG NOTIFY 4000B budget', () => {
    const longEmojiSummary = '🚀'.repeat(250);
    const normalized = normalizeGlobalTaskAuditSummary({
      verb: 'REWORK',
      round: 5,
      counts: { p0: 2, p1: 1, p2: 0, p3: 0, p4: 0 },
      blocking: ['P0'],
      summary: longEmojiSummary,
    });
    expect(normalized).toBeDefined();
    expect(Array.from(normalized!.summary!).length).toBeLessThanOrEqual(GLOBAL_TASK_AUDIT_SUMMARY_MAX_CHARS);
    expect(normalized!.summary!.endsWith('…')).toBe(true);

    const row: GlobalTaskSummaryRow = {
      serverId: 'srv-prod-01',
      serverName: 'Production Cluster Node 1',
      serverOnline: true,
      projectName: 'imcodes',
      brainSession: 'deck_imcodes_brain',
      brainLabel: 'Main Brain',
      taskId: 'tsk_notify_budget_check',
      title: '测试标题'.repeat(20),
      status: 'rework',
      flags: ['auditor_silent'],
      round: 5,
      checklist: { total: 5, implemented: 5, audited: 2 },
      executorLabel: 'Worker 1',
      auditorLabel: 'Auditor 1',
      executorModel: 'claude-opus-4-6-high',
      auditorModel: 'gpt-6.2-sol',
      liveSummary: '非常长的现场说明 '.repeat(300),
      lastAudit: normalized,
      createdAt: 1000,
      updatedAt: 2000,
      isTerminal: false,
      needsAttention: true,
    };

    const bounded = serializeBoundedPgNotifyPayload(
      row as unknown as Record<string, unknown>,
      'liveSummary',
      GLOBAL_TASK_PG_NOTIFY_MAX_BYTES,
    );
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(GLOBAL_TASK_PG_NOTIFY_MAX_BYTES);
    expect(JSON.parse(bounded).lastAudit).toEqual(normalized);
  });

  it('parses mixed [P0] + unbracketed numbered/bullet findings, multi-paragraph fields, plain numbered fields, preserves __ paths, and keeps saved auditDetails fields', () => {
    const mixedReply = [
      'Summary: Mixed format audit.',
      '',
      '1. [P0] First tagged finding',
      '',
      'Second paragraph describing first finding impact.',
      'Location: src/a__b.ts:12',
      'Proposal: Fix first invariant.',
      '',
      'Second paragraph of first proposal.',
      '',
      '2. Second plain numbered finding (P1)',
      'Location: src/nested/__init__.py:44',
      'Proposal: Fix second item cleanly.',
      '',
      '- Third plain bullet finding',
      'Proposal: Fix third item cleanly.',
    ].join('\n');

    const mixed = extractAuditFindingsFromVerdict({
      verb: 'REWORK',
      counts: { P0: 1, P1: 1, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 2,
      fullNoticeText: mixedReply,
      noticeText: mixedReply,
    }, ['P0']);

    expect(mixed?.findings).toHaveLength(3);
    expect(mixed?.findings[0]).toMatchObject({
      index: 1,
      severity: 'P0',
      blocking: true,
      location: 'src/a__b.ts:12',
    });
    expect(mixed?.findings[0]!.summary).toContain('Second paragraph describing first finding impact.');
    expect(mixed?.findings[0]!.proposal).toContain('Fix first invariant.');
    expect(mixed?.findings[0]!.proposal).toContain('Second paragraph of first proposal.');
    expect(mixed?.findings[0]!.proposal).not.toContain('Fix second item cleanly.');
    expect(mixed?.findings[1]).toMatchObject({
      index: 2,
      severity: 'P1',
      blocking: false,
      location: 'src/nested/__init__.py:44',
      proposal: 'Fix second item cleanly.',
    });
    expect(mixed?.findings[2]).toMatchObject({
      index: 3,
      blocking: false,
      summary: 'Third plain bullet finding',
      proposal: 'Fix third item cleanly.',
    });

    const plainNumberedReply = [
      '1. Missing validation guard on upload',
      '',
      'Continuation paragraph after blank line.',
      'Location: server/src/a__handler.ts:90',
      'Proposal: Validate size before write.',
      '',
      '2. Missing timeout cleanup',
      'Location: src/daemon/b__worker.ts:15',
      'Proposal: Clear timer on abort.',
    ].join('\n');

    const plainNumbered = extractAuditFindingsFromVerdict({
      verb: 'REWORK',
      counts: { P0: 2, P1: 0, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 3,
      fullNoticeText: plainNumberedReply,
      noticeText: plainNumberedReply,
    }, ['P0']);

    expect(plainNumbered?.findings).toHaveLength(2);
    expect(plainNumbered?.findings[0]).toMatchObject({
      index: 1,
      location: 'server/src/a__handler.ts:90',
      proposal: 'Validate size before write.',
    });
    expect(plainNumbered?.findings[0]!.summary).toContain('Continuation paragraph after blank line.');
    expect(plainNumbered?.findings[1]).toMatchObject({
      index: 2,
      location: 'src/daemon/b__worker.ts:15',
      proposal: 'Clear timer on abort.',
    });

    // Existing saved auditDetails (with location + proposal) must not be clobbered by a short 1-line noticeText
    const preserved = extractAuditFindingsFromVerdict({
      verb: 'REWORK',
      counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 1,
      noticeText: '[P0] Short summary headline only',
      auditDetails: {
        findings: [
          {
            severity: 'P0',
            summary: 'Full structured summary headline',
            location: 'src/saved__path.ts:77',
            proposal: 'Keep saved proposal intact',
          },
        ],
      },
    }, ['P0']);

    expect(preserved?.findings).toEqual([
      {
        index: 1,
        severity: 'P0',
        blocking: true,
        summary: 'Full structured summary headline',
        location: 'src/saved__path.ts:77',
        proposal: 'Keep saved proposal intact',
      },
    ]);

    // Unapplied (inconsistent / missing_severity) verdicts must return undefined so held PASS never appears as Passed
    expect(extractAuditFindingsFromVerdict({
      verb: 'PASS',
      counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
      judgement: 'inconsistent',
      round: 4,
      noticeText: '[P0] Still broken PASS attempt',
    }, ['P0'])).toBeUndefined();
    expect(buildGlobalTaskAuditSummary({
      verb: 'REWORK',
      counts: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
      judgement: 'missing_severity',
      round: 4,
      noticeText: 'REWORK without severities',
    }, ['P0'])).toBeUndefined();
  });

  it('preserves exact order, severity, location, and proposal when real parseTaskPairAuditDetails drops unbracketed items, and keeps zero-finding PASS Verification lines out of findings', () => {
    const mixedDaemonNotice = [
      '- [P0] First problem in bridge handler',
      'Location: server/src/ws/bridge.ts:10',
      'Proposal: Fix first problem only.',
      '',
      '2. Second problem (P0) unbracketed item',
      'Location: shared/task-pair-brief.ts:255',
      'Proposal: Fix second problem cleanly.',
      '',
      '- [P1] Third problem non-blocking follow-up',
      'Location: web/src/components/GlobalTaskBriefModal.tsx:415',
      'Proposal: Fix third problem gently.',
    ].join('\n');

    // Simulate real daemon service.ts:1049 persistence (`parseTaskPairAuditDetails` misses item #2 and cross-attributes its fields)
    const persistedAuditDetails = parseTaskPairAuditDetails(mixedDaemonNotice);
    expect(persistedAuditDetails?.findings).toHaveLength(2);

    const extracted = extractAuditFindingsFromVerdict({
      verb: 'REWORK',
      counts: { P0: 2, P1: 1, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 2,
      noticeText: mixedDaemonNotice.slice(0, 4000),
      fullNoticeText: mixedDaemonNotice,
      auditDetails: persistedAuditDetails,
    }, ['P0']);

    expect(extracted?.findings).toHaveLength(3);
    expect(extracted?.findings[0]).toMatchObject({
      index: 1,
      severity: 'P0',
      blocking: true,
      summary: 'First problem in bridge handler',
      location: 'server/src/ws/bridge.ts:10',
      proposal: 'Fix first problem only.',
    });
    expect(extracted?.findings[1]).toMatchObject({
      index: 2,
      severity: 'P0',
      blocking: true,
      summary: 'Second problem (P0) unbracketed item',
      location: 'shared/task-pair-brief.ts:255',
      proposal: 'Fix second problem cleanly.',
    });
    expect(extracted?.findings[2]).toMatchObject({
      index: 3,
      severity: 'P1',
      blocking: false,
      summary: 'Third problem non-blocking follow-up',
      location: 'web/src/components/GlobalTaskBriefModal.tsx:415',
      proposal: 'Fix third problem gently.',
    });

    // Zero-finding PASS with ## Verification checklist must yield 0 findings (not 2)
    const zeroPassReply = [
      'Summary: All acceptance criteria verified and clean.',
      '',
      '## Verification',
      '1. Ran full daemon and shared suites (98/98 passed).',
      '2. Verified Chromium height parity test (3/3 passed).',
    ].join('\n');
    const passDetail = extractAuditFindingsFromVerdict({
      verb: 'PASS',
      counts: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 3,
      noticeText: zeroPassReply,
      fullNoticeText: zeroPassReply,
      auditDetails: parseTaskPairAuditDetails(zeroPassReply),
    }, ['P0']);
    expect(passDetail?.findings).toEqual([]);
    expect(passDetail?.findingsCount).toBe(0);
    expect(passDetail?.noticeText).toContain('Ran full daemon and shared suites');

    // PASS with P2=1 + ## Verification + ## Findings includes only the P2 finding
    const passWithFollowUp = [
      'Summary: Clean PASS with one optional P2 follow-up.',
      '',
      '## Verification',
      '- Passed server tests (16/16).',
      '- Passed web tests (105/105).',
      '',
      '## Findings',
      '1. [P2] Clarify warning copy',
      'Proposal: Update copy in next cleanup.',
    ].join('\n');
    const passFollowUpDetail = extractAuditFindingsFromVerdict({
      verb: 'PASS',
      counts: { P0: 0, P1: 0, P2: 1, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 4,
      noticeText: passWithFollowUp,
      fullNoticeText: passWithFollowUp,
    }, ['P0']);
    expect(passFollowUpDetail?.findings).toHaveLength(1);
    expect(passFollowUpDetail?.findings[0]).toMatchObject({
      index: 1,
      severity: 'P2',
      blocking: false,
      summary: 'Clarify warning copy',
      proposal: 'Update copy in next cleanup.',
    });
  });

  it('keeps explicit structuredDetails findings authoritative without inheriting or cross-swapping fields from independent notice', () => {
    // 1. Reversed-order notice against explicit structured findings -> keeps structured fields & order cleanly without cross-swapping; noticeText remains available
    const reversedWithNotice = extractAuditFindingsFromVerdict({
      verb: 'REWORK',
      counts: { P0: 1, P1: 1, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 2,
      structuredDetails: {
        findings: [
          { severity: 'P0', summary: 'First problem', location: 'src/first.ts:10', proposal: 'FIRST_FIX' },
          { severity: 'P1', summary: 'Second problem' },
        ],
      },
      fullNoticeText: [
        '- [P1] Second problem',
        'Location: src/second.ts:20',
        'Proposal: SECOND_FIX',
        '',
        '- [P0] First problem',
        'Location: src/other.ts:99',
        'Proposal: OTHER_FIX',
      ].join('\n'),
    }, ['P0']);

    expect(reversedWithNotice?.findings).toEqual([
      {
        index: 1,
        severity: 'P0',
        blocking: true,
        summary: 'First problem',
        location: 'src/first.ts:10',
        proposal: 'FIRST_FIX',
      },
      {
        index: 2,
        severity: 'P1',
        blocking: false,
        summary: 'Second problem',
      },
    ]);
    expect(reversedWithNotice?.noticeText).toContain('SECOND_FIX');
    expect(reversedWithNotice?.noticeText).toContain('OTHER_FIX');

    // 2. Same-summary P0 + P1 in structuredDetails paired with an untagged numbered notice -> neither P0 nor P1 inherits the untagged notice location/proposal
    const sameSummaryDiffSeverity = extractAuditFindingsFromVerdict({
      verb: 'REWORK',
      counts: { P0: 1, P1: 1, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 3,
      structuredDetails: {
        findings: [
          { severity: 'P0', summary: 'Shared missing validation check' },
          { severity: 'P1', summary: 'Shared missing validation check' },
        ],
      },
      fullNoticeText: [
        '1. Shared missing validation check',
        'Location: src/ambiguous.ts:42',
        'Proposal: AMBIGUOUS_SHARED_PROPOSAL',
      ].join('\n'),
    }, ['P0']);

    expect(sameSummaryDiffSeverity?.findings).toEqual([
      { index: 1, severity: 'P0', blocking: true, summary: 'Shared missing validation check' },
      { index: 2, severity: 'P1', blocking: false, summary: 'Shared missing validation check' },
    ]);
    expect(sameSummaryDiffSeverity?.noticeText).toContain('AMBIGUOUS_SHARED_PROPOSAL');
  });

  it('extracts indexed, fullwidth, parenthesized, and bare P0-P4 findings while normalizing severity and guarding false positives', () => {
    const reply = [
      'Summary: Audit found multiple formatting styles in fallback output.',
      '',
      '1. [P0-1] Indexed bracketed defect',
      'Location: shared/task-pair-brief.ts:100',
      'Recommendation: Normalize indexed bracket tags.',
      '',
      '- [P1 #2] Hash-indexed finding',
      'Fix: Support hash index suffixes.',
      '',
      '### 【P2】 Fullwidth bracket finding',
      '文件: shared/task-pair-notification.ts:120',
      '修复建议: 支持中文全角方括号与修复建议字段。',
      '',
      '- 【P3-4】 Fullwidth indexed finding',
      'Proposal: Normalize fullwidth indexed severities.',
      '',
      '- (P4) Parenthesized severity finding',
      'Proposal: Keep parenthesized P4 severity.',
      '',
      '- （P1） Fullwidth parenthesized finding',
      'Proposal: Keep fullwidth parenthesized P1 severity.',
      '',
      'P0-1: Bare indexed colon finding',
      'Location: src/daemon/task-pairs/messages.ts:500',
      'Proposal: Parse bare P0-1 prefixes cleanly.',
      '',
      '2. Numbered inline finding （P0-2）',
      'Proposal: Extract normalized P0 from inline indexed tag.',
      '',
      'Validation:',
      '- Pass rate 100% across P0 budget checks and P5 hypothetical notes.',
    ].join('\n');

    const extracted = extractAuditFindingsFromVerdict({
      verb: 'REWORK',
      counts: { P0: 3, P1: 2, P2: 1, P3: 1, P4: 1 },
      judgement: 'consistent',
      round: 1,
      fullNoticeText: reply,
      noticeText: reply,
    }, ['P0']);

    expect(extracted?.findings).toHaveLength(8);
    expect(extracted?.findings.map((f) => ({ severity: f.severity, blocking: f.blocking, summary: f.summary }))).toEqual([
      { severity: 'P0', blocking: true, summary: 'Indexed bracketed defect' },
      { severity: 'P1', blocking: false, summary: 'Hash-indexed finding' },
      { severity: 'P2', blocking: false, summary: 'Fullwidth bracket finding' },
      { severity: 'P3', blocking: false, summary: 'Fullwidth indexed finding' },
      { severity: 'P4', blocking: false, summary: 'Parenthesized severity finding' },
      { severity: 'P1', blocking: false, summary: 'Fullwidth parenthesized finding' },
      { severity: 'P0', blocking: true, summary: 'Bare indexed colon finding' },
      { severity: 'P0', blocking: true, summary: 'Numbered inline finding （P0-2）' },
    ]);
    expect(extracted?.findings[0]).toMatchObject({
      location: 'shared/task-pair-brief.ts:100',
      proposal: 'Normalize indexed bracket tags.',
    });
    expect(extracted?.findings[1]?.proposal).toBe('Support hash index suffixes.');
    expect(extracted?.findings[2]).toMatchObject({
      location: 'shared/task-pair-notification.ts:120',
      proposal: '支持中文全角方括号与修复建议字段。',
    });
    expect(extracted?.findings.some((f) => /Pass rate 100%|P0 budget|P5/.test(f.summary))).toBe(false);
  });

  it('ignores P0-P4 tagged lines inside Validation/Tests/Next steps sections and resumes on Findings/Issues', () => {
    const zeroPassTexts = [
      ['Summary: Clean.', '', 'Validation:', '- (P0) Existing login smoke passed'].join('\n'),
      ['Summary: Clean.', '', 'Tests:', '### 【P0-1】 Existing login smoke passed'].join('\n'),
      ['Summary: Clean.', '', 'Next steps:', '1. [P0-1] Schedule follow-up coverage'].join('\n'),
      ['Summary: Clean.', '', '## Validation', '- (P0) Existing login smoke passed', '', '### Tests', '### 【P0-1】 Suite ok', '', '## Next steps', '1. [P0-1] Follow-up'].join('\n'),
    ];
    for (const text of zeroPassTexts) {
      const detail = extractAuditFindingsFromVerdict({
        verb: 'PASS',
        counts: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
        judgement: 'consistent',
        round: 1,
        noticeText: text,
        fullNoticeText: text,
        auditDetails: parseTaskPairAuditDetails(text),
      }, ['P0']);
      expect(detail?.findings).toEqual([]);
      expect(detail?.findingsCount).toBe(0);
    }

    const interleaved = [
      '- [P1] Prior finding before validation',
      'Location: shared/task-pair-brief.ts:10',
      'Proposal: Keep finding prior to validation section.',
      '',
      'Validation:',
      '- (P0) Existing login smoke passed',
      '',
      'Tests:',
      '### 【P0-1】 Existing login smoke passed',
      '',
      'Next steps:',
      '1. [P0-1] Schedule follow-up coverage',
      '',
      '## Findings',
      '- [P0-2] Real defect after validation',
      'Location: shared/task-pair-brief.ts:188',
      'Proposal: Resume extraction under Findings.',
      '',
      'Issues:',
      '- (P2-1) Real issue under Issues header',
      'Proposal: Resume extraction under Issues.',
    ].join('\n');

    const extracted = extractAuditFindingsFromVerdict({
      verb: 'REWORK',
      counts: { P0: 1, P1: 1, P2: 1, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 2,
      noticeText: interleaved,
      fullNoticeText: interleaved,
      auditDetails: parseTaskPairAuditDetails(interleaved),
    }, ['P0']);
    expect(extracted?.findings.map((f) => ({ severity: f.severity, summary: f.summary }))).toEqual([
      { severity: 'P1', summary: 'Prior finding before validation' },
      { severity: 'P0', summary: 'Real defect after validation' },
      { severity: 'P2', summary: 'Real issue under Issues header' },
    ]);
    expect(extracted?.nextStep).toContain('Schedule follow-up coverage');
  });

  it('rejects glued numeric suffixes like [P42] and (P01) while keeping explicit delimited indexes', () => {
    const invalidOnly = [
      '[P42] Imported priority level',
      '(P01) Numeric code label',
      '【P42】 Fullwidth glued digits',
      '（P01） Fullwidth paren glued digits',
      'P42: Bare glued digits',
      '1. [P42] Numbered glued digits',
      '- (P01) Bullet glued digits',
      '- [P5] Out of range priority',
      '1. [P42-1] Invalid base level with suffix',
    ].join('\n');

    const zeroPass = extractAuditFindingsFromVerdict({
      verb: 'PASS',
      counts: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 1,
      noticeText: invalidOnly,
      fullNoticeText: invalidOnly,
      auditDetails: parseTaskPairAuditDetails(invalidOnly),
    }, ['P0']);
    expect(zeroPass?.findings).toEqual([]);

    const mixedList = extractAuditFindingsFromVerdict({
      verb: 'REWORK',
      counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
      judgement: 'consistent',
      round: 1,
      noticeText: [
        '1. [P42] Imported priority level',
        '2. (P01) Numeric priority code',
        '3. [P0 #1] Valid hash-indexed finding',
        'Proposal: Keep delimited indexes valid.',
      ].join('\n'),
      fullNoticeText: [
        '1. [P42] Imported priority level',
        '2. (P01) Numeric priority code',
        '3. [P0 #1] Valid hash-indexed finding',
        'Proposal: Keep delimited indexes valid.',
      ].join('\n'),
    }, ['P0']);
    expect(mixedList?.findings.map((f) => f.severity)).toEqual([undefined, undefined, 'P0']);
  });

  it('preserves explicit findings following single-line Validation/Tests/Next steps summaries', () => {
    for (const prefix of [
      'Validation: 12 tests passed.',
      'Tests: 83/83 passed.',
      'Next steps: deploy after fixing timeout.',
    ]) {
      const text = [
        prefix,
        '',
        '- [P0] Incorrect timeout handling',
        'Evidence: timeout=0 wraps immediately.',
        'Proposal: Require a strictly positive timeout.',
      ].join('\n');
      const extracted = extractAuditFindingsFromVerdict({
        verb: 'REWORK',
        counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
        judgement: 'consistent',
        round: 1,
        noticeText: text,
        fullNoticeText: text,
        auditDetails: parseTaskPairAuditDetails(text),
      }, ['P0']);
      expect(extracted?.findings).toHaveLength(1);
      expect(extracted?.findings[0]).toMatchObject({
        severity: 'P0',
        blocking: true,
        summary: 'Incorrect timeout handling',
        proposal: 'Require a strictly positive timeout.',
      });
    }
  });

  it('skips indented child items under inline Validation/Tests/Next steps lead-ins while keeping subsequent top-level findings', () => {
    for (const leadIn of [
      'Validation: The following checks passed.',
      'Tests: Ran the following checks.',
      'Next steps: Track the following follow-ups.',
    ]) {
      const onlyIndented = [
        leadIn,
        '  - (P0) Existing login smoke passed',
        '  ### 【P0-1】 Nested verification heading',
      ].join('\n');
      const passClean = extractAuditFindingsFromVerdict({
        verb: 'PASS',
        counts: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
        judgement: 'consistent',
        round: 1,
        noticeText: onlyIndented,
        fullNoticeText: onlyIndented,
        auditDetails: parseTaskPairAuditDetails(onlyIndented),
      }, ['P0']);
      expect(passClean?.findings).toEqual([]);

      const withTopLevelAfter = [
        leadIn,
        '  - (P0) Existing login smoke passed',
        '- [P0] Top-level blocking finding immediately after indented validation',
        'Proposal: Fix the top-level invariant.',
      ].join('\n');
      const reworkExtracted = extractAuditFindingsFromVerdict({
        verb: 'REWORK',
        counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
        judgement: 'consistent',
        round: 1,
        noticeText: withTopLevelAfter,
        fullNoticeText: withTopLevelAfter,
        auditDetails: parseTaskPairAuditDetails(withTopLevelAfter),
      }, ['P0']);
      expect(reworkExtracted?.findings).toHaveLength(1);
      expect(reworkExtracted?.findings[0]).toMatchObject({
        severity: 'P0',
        blocking: true,
        summary: 'Top-level blocking finding immediately after indented validation',
      });

      const withBlankLines = [
        leadIn,
        '',
        '  - (P0) Existing login smoke passed',
        '',
        '- [P0] Top-level blocking finding after blank lines',
        'Proposal: Fix the top-level invariant.',
      ].join('\n');
      const blankSeparated = extractAuditFindingsFromVerdict({
        verb: 'REWORK',
        counts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
        judgement: 'consistent',
        round: 1,
        noticeText: withBlankLines,
        fullNoticeText: withBlankLines,
        auditDetails: parseTaskPairAuditDetails(withBlankLines),
      }, ['P0']);
      expect(blankSeparated?.findings).toHaveLength(1);
      expect(blankSeparated?.findings[0]).toMatchObject({
        severity: 'P0',
        blocking: true,
        summary: 'Top-level blocking finding after blank lines',
      });
    }
  });
});

describe('normalizeGlobalTaskSchedulingSummary', () => {
  it('unwraps projected details.brief scheduling envelopes and bounds deps, titles, and note', () => {
    const overlongTitle = 'T'.repeat(GLOBAL_TASK_SCHEDULING_TITLE_MAX_CHARS + 25);
    const overlongNote = 'N'.repeat(GLOBAL_TASK_SCHEDULING_NOTE_MAX_CHARS + 30);
    const manyDeps = Array.from({ length: GLOBAL_TASK_SCHEDULING_MAX_DEPS + 5 }, (_, idx) => `tsk_dep_${idx}`);
    manyDeps[1] = '  tsk_dep_0 '; // duplicate should be dropped

    const normalized = normalizeGlobalTaskSchedulingSummary({
      manual: true,
      dependsOn: [],
      details: {
        brief: {
          dependsOn: manyDeps,
          completedDepIds: ['tsk_dep_0', 'tsk_dep_0', 'tsk_dep_outside'],
          note: `  wait   on \n  ${overlongNote} `,
          dependencyTitles: {
            tsk_dep_0: overlongTitle,
            tsk_dep_2: 'tsk_dep_2', // raw ID placeholder dropped
            tsk_dep_unused: 'Should be ignored because not in dependsOn',
          },
        },
      },
    });

    expect(normalized).toBeDefined();
    expect(normalized?.manual).toBe(true);
    expect(normalized?.dependsOn).toHaveLength(GLOBAL_TASK_SCHEDULING_MAX_DEPS);
    expect(normalized?.dependsOn?.[0]).toBe('tsk_dep_0');
    expect(normalized?.dependsOn).not.toContain(`tsk_dep_${GLOBAL_TASK_SCHEDULING_MAX_DEPS + 4}`);
    expect(normalized?.completedDepIds).toEqual(['tsk_dep_0']);
    expect(normalized?.dependencyTitles?.tsk_dep_0).toHaveLength(GLOBAL_TASK_SCHEDULING_TITLE_MAX_CHARS);
    expect(normalized?.dependencyTitles?.tsk_dep_2).toBeUndefined();
    expect(normalized?.dependencyTitles?.tsk_dep_unused).toBeUndefined();
    expect(normalized?.note?.length).toBeLessThanOrEqual(GLOBAL_TASK_SCHEDULING_NOTE_MAX_CHARS);
  });

  it('returns undefined when scheduling has no manual hold, dependencies, or note', () => {
    expect(normalizeGlobalTaskSchedulingSummary(undefined)).toBeUndefined();
    expect(normalizeGlobalTaskSchedulingSummary(null)).toBeUndefined();
    expect(normalizeGlobalTaskSchedulingSummary({ manual: false, dependsOn: [], note: '   ' })).toBeUndefined();
    expect(normalizeGlobalTaskSchedulingSummary({ manual: false, dependsOn: [], note: 'Leftover pause note after resume' })).toBeUndefined();
  });
});
