import { describe, expect, it } from 'vitest';
import {
  ORG_DISPATCH_DERIVED_BADGE,
  ORG_DISPATCH_MAX_ID_CHARS,
  ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE,
  ORG_DISPATCH_RECEIPT_FOOTER_LINE,
  ORG_DISPATCH_REPORT_ACTION,
  ORG_DISPATCH_REPORT_FOOTER_LINE,
  ORG_DISPATCH_REPORT_IDEMPOTENCY_PREFIX,
  ORG_DISPATCH_REPORT_PREFIX,
  ORG_DISPATCH_STATUS,
  buildOrgDispatchDeliveryKey,
  buildOrgDispatchReportDeliveryKey,
  deriveOrgDispatchDisplayState,
  formatOrgDispatchEnvelope,
  formatOrgDispatchPreviewText,
  formatOrgDispatchReportMessage,
  formatOrgDispatchReportPreviewText,
  isOrgDispatchStatus,
  isOrgDispatchTerminalStatus,
  parseOrgDispatchDeliveryMessage,
  parseOrgDispatchEnvelope,
  parseOrgDispatchReportMessage,
} from '../../shared/org-dispatches.js';

describe('shared/org-dispatches', () => {
  it('validates strictly 3 durable statuses and terminal checks', () => {
    expect(isOrgDispatchStatus('dispatched')).toBe(true);
    expect(isOrgDispatchStatus('completed')).toBe(true);
    expect(isOrgDispatchStatus('cancelled')).toBe(true);
    expect(isOrgDispatchStatus('in_progress')).toBe(false);
    expect(isOrgDispatchStatus('')).toBe(false);

    expect(isOrgDispatchTerminalStatus(ORG_DISPATCH_STATUS.DISPATCHED)).toBe(false);
    expect(isOrgDispatchTerminalStatus(ORG_DISPATCH_STATUS.COMPLETED)).toBe(true);
    expect(isOrgDispatchTerminalStatus(ORG_DISPATCH_STATUS.CANCELLED)).toBe(true);
  });

  it('derives live progress badges purely from durable status and runtime signals', () => {
    expect(deriveOrgDispatchDisplayState(
      { status: ORG_DISPATCH_STATUS.COMPLETED, deliveredAt: 1000, targetSessionKey: 'deck_a' },
      { hasPendingAskUser: true, sessionBusy: true },
    )).toEqual({ status: 'completed', badge: ORG_DISPATCH_DERIVED_BADGE.COMPLETED, isTerminal: true });

    expect(deriveOrgDispatchDisplayState(
      { status: ORG_DISPATCH_STATUS.CANCELLED, deliveredAt: null, targetSessionKey: null },
      { sessionOnline: true },
    )).toEqual({ status: 'cancelled', badge: ORG_DISPATCH_DERIVED_BADGE.CANCELLED, isTerminal: true });

    expect(deriveOrgDispatchDisplayState(
      { status: ORG_DISPATCH_STATUS.DISPATCHED, deliveredAt: 1000, targetSessionKey: 'deck_a', needsDecision: true },
      { sessionBusy: true },
    )).toEqual({ status: 'dispatched', badge: ORG_DISPATCH_DERIVED_BADGE.NEEDS_DECISION, isTerminal: false });

    expect(deriveOrgDispatchDisplayState(
      { status: ORG_DISPATCH_STATUS.DISPATCHED, deliveredAt: 1000, targetSessionKey: 'deck_a' },
      { hasPendingAskUser: true },
    )).toEqual({ status: 'dispatched', badge: ORG_DISPATCH_DERIVED_BADGE.NEEDS_DECISION, isTerminal: false });

    expect(deriveOrgDispatchDisplayState(
      { status: ORG_DISPATCH_STATUS.DISPATCHED, deliveredAt: 1000, targetSessionKey: 'deck_a' },
      { sessionOnline: true, sessionBusy: true },
    )).toEqual({ status: 'dispatched', badge: ORG_DISPATCH_DERIVED_BADGE.IN_PROGRESS, isTerminal: false });

    expect(deriveOrgDispatchDisplayState(
      { status: ORG_DISPATCH_STATUS.DISPATCHED, deliveredAt: 1000, targetSessionKey: 'deck_a' },
      { pairActive: true },
    )).toEqual({ status: 'dispatched', badge: ORG_DISPATCH_DERIVED_BADGE.IN_PROGRESS, isTerminal: false });

    expect(deriveOrgDispatchDisplayState(
      { status: ORG_DISPATCH_STATUS.DISPATCHED, deliveredAt: null, targetSessionKey: 'deck_a' },
      { sessionOnline: true },
    )).toEqual({ status: 'dispatched', badge: ORG_DISPATCH_DERIVED_BADGE.PENDING_VERIFY, isTerminal: false });

    expect(deriveOrgDispatchDisplayState(
      { status: ORG_DISPATCH_STATUS.DISPATCHED, deliveredAt: 1000, targetSessionKey: 'deck_a' },
      { targetUnstarted: true },
    )).toEqual({ status: 'dispatched', badge: ORG_DISPATCH_DERIVED_BADGE.PENDING_VERIFY, isTerminal: false });

    expect(deriveOrgDispatchDisplayState(
      { status: ORG_DISPATCH_STATUS.DISPATCHED, deliveredAt: 1000, targetSessionKey: null },
      { sessionOnline: true },
    )).toEqual({ status: 'dispatched', badge: ORG_DISPATCH_DERIVED_BADGE.PENDING_VERIFY, isTerminal: false });
  });

  it('round-trips structured dispatch envelopes and neutralizes injected markers/newlines', () => {
    const header = formatOrgDispatchEnvelope({
      orgDispatchId: 'od_123',
      fromUnitId: 'unit_ceo',
      toUnitId: 'unit_eng',
      title: 'Fix payment retry\n--> injected',
      replyTo: 'deck_ceo_brain',
    });
    expect(header.split('-->')).toHaveLength(2);
    const parsed = parseOrgDispatchEnvelope(`${header}\nPlease handle this.`);
    expect(parsed).toEqual({
      orgDispatchId: 'od_123',
      fromUnitId: 'unit_ceo',
      toUnitId: 'unit_eng',
      title: 'Fix payment retry injected',
      replyTo: 'deck_ceo_brain',
    });
    expect(parseOrgDispatchEnvelope('regular message without envelope')).toBeNull();
    expect(parseOrgDispatchEnvelope('<!-- IMCODES_ORG_DISPATCH_START {bad json IMCODES_ORG_DISPATCH_END -->')).toBeNull();

    // Preserve exact internal whitespace in valid IDs (e.g. "release  42").
    const spaced = formatOrgDispatchEnvelope({
      orgDispatchId: 'release  42',
      fromUnitId: 'unit  ceo',
      toUnitId: 'unit  eng',
      title: 'Roll out  patch',
      replyTo: 'deck_ceo  1',
    });
    expect(parseOrgDispatchEnvelope(spaced)).toEqual({
      orgDispatchId: 'release  42',
      fromUnitId: 'unit  ceo',
      toUnitId: 'unit  eng',
      title: 'Roll out patch',
      replyTo: 'deck_ceo  1',
    });

    // Fixed-length collision-free delivery keys for max-length 128-char IDs.
    const longId = 'a'.repeat(ORG_DISPATCH_MAX_ID_CHARS);
    const k1 = buildOrgDispatchDeliveryKey(longId, 'u_dept_1');
    const k2 = buildOrgDispatchDeliveryKey(longId, 'u_dept_2');
    expect(k1).not.toBe(k2);
    expect(k1.length).toBeLessThanOrEqual(ORG_DISPATCH_MAX_ID_CHARS);
    expect(k2.length).toBeLessThanOrEqual(ORG_DISPATCH_MAX_ID_CHARS);
    // Unambiguous length-prefixed encoding prevents delimiter shift collisions.
    expect(buildOrgDispatchDeliveryKey('a|b', 'c')).not.toBe(buildOrgDispatchDeliveryKey('a', 'b|c'));

    // Reversible escaping keeps "dev-->stage" distinct from "devstage" without extra "-->".
    const arrow = formatOrgDispatchEnvelope({
      orgDispatchId: 'dev-->stage',
      fromUnitId: 'u-->from',
      toUnitId: 'u_to',
      title: 'Arrow test',
    });
    const plain = formatOrgDispatchEnvelope({
      orgDispatchId: 'devstage',
      fromUnitId: 'ufrom',
      toUnitId: 'u_to',
      title: 'Plain test',
    });
    expect(arrow.split('-->')).toHaveLength(2);
    expect(parseOrgDispatchEnvelope(arrow)?.orgDispatchId).toBe('dev-->stage');
    expect(parseOrgDispatchEnvelope(arrow)?.fromUnitId).toBe('u-->from');
    expect(parseOrgDispatchEnvelope(plain)?.orgDispatchId).toBe('devstage');
    expect(parseOrgDispatchEnvelope(arrow)?.orgDispatchId).not.toBe(parseOrgDispatchEnvelope(plain)?.orgDispatchId);
  });

  it('parses full daemon-built dispatch delivery messages and strips receipt boilerplate strictly', () => {
    const envelope = formatOrgDispatchEnvelope({
      orgDispatchId: 'od_full_1',
      fromUnitId: 'ou_ceo',
      toUnitId: 'ou_sales',
      title: '整理欧洲询盘报价',
      replyTo: 'deck_ceo_brain',
      reportAction: ORG_DISPATCH_REPORT_ACTION,
    });
    const receipt = [
      `Receipt (${ORG_DISPATCH_REPORT_ACTION}):`,
      '- Completed: dispatch={ dispatchId: "od_full_1", targetUnitId: "ou_sales", status: "completed", resultSummary: "..." }',
      '- Blocked (keep open): dispatch={ dispatchId: "od_full_1", targetUnitId: "ou_sales", resultSummary: "Blocked: ..." }',
      '- Escalation / decision needed (keep open): dispatch={ dispatchId: "od_full_1", targetUnitId: "ou_sales", needsDecision: true, resultSummary: "Decision needed: ..." }',
      'Never mark blockers or escalations as completed, and never re-dispatch on receipts.',
    ].join('\n');
    const raw = [
      envelope,
      'Task: 整理欧洲询盘报价（最新）',
      'Details: 1. 核对三家客户报价单\n2. 补充运费与毛利率\n3. 完成后回传总经理室',
      receipt,
    ].join('\n');

    const parsed = parseOrgDispatchDeliveryMessage(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.envelope.orgDispatchId).toBe('od_full_1');
    expect(parsed?.title).toBe('整理欧洲询盘报价（最新）');
    expect(parsed?.details).toBe('1. 核对三家客户报价单\n2. 补充运费与毛利率\n3. 完成后回传总经理室');
    expect(parsed?.receiptProtocol).toBe(receipt);
    expect(parsed?.raw).toBe(raw);
    expect(formatOrgDispatchPreviewText(parsed!)).toBe('整理欧洲询盘报价（最新） — 1. 核对三家客户报价单 2. 补充运费与毛利率 3. 完成后回传总经理室');
  });

  it('handles title-only dispatches, custom prose, escaped newlines, escaped arrows, and rejects mid-message/malformed markers', () => {
    const envelope = formatOrgDispatchEnvelope({
      orgDispatchId: 'dev-->stage',
      fromUnitId: 'u-->ceo',
      toUnitId: 'ou_eng',
      title: 'Check prod logs',
    });

    // Title-only dispatch (no Details line)
    const titleOnly = parseOrgDispatchDeliveryMessage(`${envelope}\nTask: Check prod logs\nReceipt (${ORG_DISPATCH_REPORT_ACTION}):\n- Completed: dispatch={}\nNever mark blockers or escalations as completed, and never re-dispatch on receipts.`);
    expect(titleOnly?.title).toBe('Check prod logs');
    expect(titleOnly?.details).toBe('');
    expect(titleOnly?.envelope.orgDispatchId).toBe('dev-->stage');
    expect(formatOrgDispatchPreviewText(titleOnly!)).toBe('Check prod logs');

    // Custom freeform prose without Task:/Details: prefixes
    const customProse = parseOrgDispatchDeliveryMessage(`${envelope}\nPlease inspect the alert before 18:00.`);
    expect(customProse?.title).toBe('Check prod logs');
    expect(customProse?.details).toBe('Please inspect the alert before 18:00.');

    // Escaped \n separators on a single line (timeline serialized form)
    const escaped = parseOrgDispatchDeliveryMessage(`${envelope}\\nTask: Escaped Task\\nDetails: Line A\\nLine B\\nReceipt (${ORG_DISPATCH_REPORT_ACTION}):\\n- Completed: dispatch={}`);
    expect(escaped?.title).toBe('Escaped Task');
    expect(escaped?.details).toBe('Line A\nLine B');

    // Mentioning Receipt header followed by regular prose inside Details must NOT truncate user details
    const trickyDetails = [
      envelope,
      'Task: Document receipt format',
      `Details: Quote example:\nReceipt (${ORG_DISPATCH_REPORT_ACTION}):\nThis explanatory line is user prose and must remain visible.`,
    ].join('\n');
    const trickyParsed = parseOrgDispatchDeliveryMessage(trickyDetails);
    expect(trickyParsed?.details).toContain('This explanatory line is user prose and must remain visible.');
    expect(trickyParsed?.receiptProtocol).toBeUndefined();

    // Custom checklist bullets, bare headers, footer-only blocks, or non-dispatch bullets must NEVER be stripped
    const checklistDetails = [
      envelope,
      'Task: Invoice checklist',
      `Details: checklist\nReceipt (${ORG_DISPATCH_REPORT_ACTION}):\n- confirm invoice\n- send PDF`,
    ].join('\n');
    const checklistParsed = parseOrgDispatchDeliveryMessage(checklistDetails);
    expect(checklistParsed?.details).toContain('- confirm invoice');
    expect(checklistParsed?.details).toContain('- send PDF');
    expect(checklistParsed?.receiptProtocol).toBeUndefined();

    const bareHeaderDetails = [
      envelope,
      'Task: Bare header',
      `Details: Keep header\nReceipt (${ORG_DISPATCH_REPORT_ACTION}):`,
    ].join('\n');
    const bareHeaderParsed = parseOrgDispatchDeliveryMessage(bareHeaderDetails);
    expect(bareHeaderParsed?.details).toContain(`Receipt (${ORG_DISPATCH_REPORT_ACTION}):`);
    expect(bareHeaderParsed?.receiptProtocol).toBeUndefined();

    const footerOnlyDetails = [
      envelope,
      'Task: Footer only',
      `Details: Keep note\nReceipt (${ORG_DISPATCH_REPORT_ACTION}):\nNever mark blockers or escalations as completed, and never re-dispatch on receipts.`,
    ].join('\n');
    const footerOnlyParsed = parseOrgDispatchDeliveryMessage(footerOnlyDetails);
    expect(footerOnlyParsed?.details).toContain('Never mark blockers or escalations as completed');
    expect(footerOnlyParsed?.receiptProtocol).toBeUndefined();

    const missingPayloadBullet = [
      envelope,
      'Task: Missing dispatch payload',
      `Details: Keep bullet\nReceipt (${ORG_DISPATCH_REPORT_ACTION}):\n- Completed: confirm invoice`,
    ].join('\n');
    const missingPayloadParsed = parseOrgDispatchDeliveryMessage(missingPayloadBullet);
    expect(missingPayloadParsed?.details).toContain('- Completed: confirm invoice');
    expect(missingPayloadParsed?.receiptProtocol).toBeUndefined();

    const mixedKnownAndCustom = [
      envelope,
      'Task: Mixed tail',
      `Details: Keep all\nReceipt (${ORG_DISPATCH_REPORT_ACTION}):\n- Completed: dispatch={}\n- send PDF copy to finance`,
    ].join('\n');
    const mixedParsed = parseOrgDispatchDeliveryMessage(mixedKnownAndCustom);
    expect(mixedParsed?.details).toContain('- send PDF copy to finance');
    expect(mixedParsed?.receiptProtocol).toBeUndefined();

    // New auto-notify receipt tail parses cleanly alongside legacy receipt tails.
    const withAutoNotify = [
      envelope,
      'Task: Roll call',
      'Details: Please report in.',
      `Receipt (${ORG_DISPATCH_REPORT_ACTION}):`,
      '- Completed: dispatch={ dispatchId: "od_1", targetUnitId: "u_sales", status: "completed", resultSummary: "..." }',
      ORG_DISPATCH_RECEIPT_FOOTER_LINE,
      ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE,
    ].join('\n');
    const autoNotifyParsed = parseOrgDispatchDeliveryMessage(withAutoNotify);
    expect(autoNotifyParsed?.details).toBe('Please report in.');
    expect(autoNotifyParsed?.receiptProtocol).toContain(ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE);

    // Auto-notify line alone without known dispatch bullets must NOT be stripped.
    const autoNotifyOnly = [
      envelope,
      'Task: Auto notify only',
      `Details: Keep note\nReceipt (${ORG_DISPATCH_REPORT_ACTION}):\n${ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE}`,
    ].join('\n');
    const autoNotifyOnlyParsed = parseOrgDispatchDeliveryMessage(autoNotifyOnly);
    expect(autoNotifyOnlyParsed?.details).toContain(ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE);
    expect(autoNotifyOnlyParsed?.receiptProtocol).toBeUndefined();

    // Mid-message mention must NEVER match
    expect(parseOrgDispatchDeliveryMessage(`FYI here is the marker:\n${envelope}\nTask: Fake`)).toBeNull();
    // Malformed / missing required fields must NEVER match
    expect(parseOrgDispatchDeliveryMessage('<!-- IMCODES_ORG_DISPATCH_START {"title":"Missing ids"} IMCODES_ORG_DISPATCH_END -->\nTask: Bad')).toBeNull();
    expect(parseOrgDispatchDeliveryMessage('<!-- IMCODES_ORG_DISPATCH_START {bad IMCODES_ORG_DISPATCH_END -->')).toBeNull();
    expect(parseOrgDispatchDeliveryMessage('<!-- IMCODES_ORG_DISPATCH_START {"orgDispatchId":"1","toUnitId":"2","title":"Unclosed"}')).toBeNull();
    expect(parseOrgDispatchDeliveryMessage('')).toBeNull();
    expect(parseOrgDispatchDeliveryMessage(null)).toBeNull();
  });

  it('formats upward org-dispatch reports and builds collision-safe report delivery keys without matching inbound dispatch envelopes', () => {
    const completed = {
      dispatchId: 'od_rpt_1',
      targetUnitId: 'u_sales',
      targetUnitName: 'Sales Dept',
      title: 'Dept Roll Call',
      status: ORG_DISPATCH_STATUS.COMPLETED,
      needsDecision: false,
      resultSummary: 'All members checked in.',
      taskId: 'tsk_abc',
    };
    const msg = formatOrgDispatchReportMessage(completed);
    expect(msg).toContain(`${ORG_DISPATCH_REPORT_PREFIX} completed — Dept Roll Call`);
    expect(msg).toContain('From Unit: Sales Dept (u_sales)');
    expect(msg).toContain('Dispatch ID: od_rpt_1');
    expect(msg).toContain('Task ID: tsk_abc');
    expect(msg).toContain('Summary: All members checked in.');
    expect(msg).toContain('Do not re-dispatch on this report');
    // Upward report MUST NEVER be misparsed as a new inbound task dispatch card.
    expect(parseOrgDispatchDeliveryMessage(msg)).toBeNull();

    const escalation = {
      ...completed,
      status: ORG_DISPATCH_STATUS.DISPATCHED,
      needsDecision: true,
      resultSummary: 'Need budget approval',
    };
    expect(formatOrgDispatchReportMessage(escalation)).toContain(`${ORG_DISPATCH_REPORT_PREFIX} needs_decision`);

    const k1 = buildOrgDispatchReportDeliveryKey(completed);
    const k1Dup = buildOrgDispatchReportDeliveryKey({ ...completed });
    const k2 = buildOrgDispatchReportDeliveryKey(escalation);
    const k3 = buildOrgDispatchReportDeliveryKey({ ...completed, resultSummary: 'Updated summary' });
    expect(k1.startsWith(ORG_DISPATCH_REPORT_IDEMPOTENCY_PREFIX)).toBe(true);
    expect(k1).toBe(k1Dup);
    expect(k1).not.toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1.length).toBeLessThan(64);
  });

  it('round-trips upward [OrgDispatchReport] messages across real/escaped newlines, multi-line markdown, parens in unit names, and rejects non-reports', () => {
    const raw = formatOrgDispatchReportMessage({
      dispatchId: 'od_round_1',
      targetUnitId: 'ou_fin',
      targetUnitName: 'Finance Dept (Global)',
      title: 'Q4 Close Status',
      status: ORG_DISPATCH_STATUS.COMPLETED,
      needsDecision: false,
      resultSummary: '- Ledger reconciled\n- **Variance**: 0\nSee note below.',
      taskId: 'tsk_fin_1',
    });
    const parsed = parseOrgDispatchReportMessage(raw);
    expect(parsed).toEqual({
      status: 'completed',
      title: 'Q4 Close Status',
      fromUnitName: 'Finance Dept (Global)',
      fromUnitId: 'ou_fin',
      dispatchId: 'od_round_1',
      taskId: 'tsk_fin_1',
      summary: '- Ledger reconciled\n- **Variance**: 0\nSee note below.',
      raw,
    });
    expect(formatOrgDispatchReportPreviewText(parsed!)).toBe(
      'Finance Dept (Global): Q4 Close Status — - Ledger reconciled - **Variance**: 0 See note below.',
    );

    // Escaped newlines (serialized timeline form).
    const escaped = [
      `${ORG_DISPATCH_REPORT_PREFIX} needs_decision — Budget Check`,
      'From Unit: ou_ops',
      'Dispatch ID: od_esc_1',
      'Status: needs_decision',
      'Summary: Line 1\\nLine 2',
      ORG_DISPATCH_REPORT_FOOTER_LINE,
    ].join('\\n');
    const parsedEscaped = parseOrgDispatchReportMessage(escaped);
    expect(parsedEscaped).toMatchObject({
      status: 'needs_decision',
      title: 'Budget Check',
      fromUnitId: 'ou_ops',
      dispatchId: 'od_esc_1',
      summary: 'Line 1\nLine 2',
    });
    expect(parsedEscaped?.fromUnitName).toBeUndefined();

    // Mentioning the footer inside multi-line summary (not last line) must keep user content intact.
    const internalMention = [
      `${ORG_DISPATCH_REPORT_PREFIX} completed — Format doc`,
      'From Unit: Docs (ou_docs)',
      'Dispatch ID: od_doc_1',
      'Status: completed',
      `Summary: Quoted example:\n${ORG_DISPATCH_REPORT_FOOTER_LINE}\nUser continuation stays visible.`,
      ORG_DISPATCH_REPORT_FOOTER_LINE,
    ].join('\n');
    const parsedMention = parseOrgDispatchReportMessage(internalMention);
    expect(parsedMention?.summary).toContain('User continuation stays visible.');
    expect(parsedMention?.summary).toContain(ORG_DISPATCH_REPORT_FOOTER_LINE);

    // Ordinary prose, mid-message mentions, and incomplete/mismatched reports return null.
    expect(parseOrgDispatchReportMessage('Regular chat message')).toBeNull();
    expect(parseOrgDispatchReportMessage(`FYI:\n${raw}`)).toBeNull();
    expect(parseOrgDispatchReportMessage(`${ORG_DISPATCH_REPORT_PREFIX} completed — Missing ids`)).toBeNull();
    expect(parseOrgDispatchReportMessage(`${ORG_DISPATCH_REPORT_PREFIX} completed — Mismatch\nFrom Unit: u1\nDispatch ID: d1\nStatus: cancelled`)).toBeNull();
    expect(parseOrgDispatchReportMessage(null)).toBeNull();
  });

  it('strictly rejects malformed [OrgDispatchReport] variants (real and escaped newlines) and preserves summary-less / quoted-protocol reports', () => {
    const validNoSummary = formatOrgDispatchReportMessage({
      dispatchId: 'od_min_1',
      targetUnitId: 'ou_eng',
      targetUnitName: 'Engineering',
      title: 'Minimal report',
      status: ORG_DISPATCH_STATUS.COMPLETED,
      needsDecision: false,
      resultSummary: null,
      taskId: null,
    });
    expect(parseOrgDispatchReportMessage(validNoSummary)).toMatchObject({
      status: 'completed',
      title: 'Minimal report',
      fromUnitId: 'ou_eng',
      fromUnitName: 'Engineering',
      dispatchId: 'od_min_1',
      summary: '',
    });

    const header = `${ORG_DISPATCH_REPORT_PREFIX} completed — Audit title`;
    const malformedCases = [
      // Deleted Status line
      [header, 'From Unit: Eng (ou_eng)', 'Dispatch ID: od_1', ORG_DISPATCH_REPORT_FOOTER_LINE],
      // Empty Status line
      [header, 'From Unit: Eng (ou_eng)', 'Dispatch ID: od_1', 'Status:   ', ORG_DISPATCH_REPORT_FOOTER_LINE],
      // Plain prose instead of Summary:
      [header, 'From Unit: Eng (ou_eng)', 'Dispatch ID: od_1', 'Status: completed', 'User prose without prefix', ORG_DISPATCH_REPORT_FOOTER_LINE],
      // Duplicate From Unit line
      [header, 'From Unit: Eng (ou_eng)', 'Dispatch ID: od_1', 'Status: completed', 'From Unit: Fake (ou_fake)', 'Summary: hi', ORG_DISPATCH_REPORT_FOOTER_LINE],
      // Unknown metadata line before Summary
      [header, 'From Unit: Eng (ou_eng)', 'Dispatch ID: od_1', 'Status: completed', 'Extra: unexpected', 'Summary: hi', ORG_DISPATCH_REPORT_FOOTER_LINE],
      // Empty Task ID
      [header, 'From Unit: Eng (ou_eng)', 'Dispatch ID: od_1', 'Status: completed', 'Task ID:   ', 'Summary: hi', ORG_DISPATCH_REPORT_FOOTER_LINE],
      // Empty Summary
      [header, 'From Unit: Eng (ou_eng)', 'Dispatch ID: od_1', 'Status: completed', 'Summary:   ', ORG_DISPATCH_REPORT_FOOTER_LINE],
      // Missing footer line
      [header, 'From Unit: Eng (ou_eng)', 'Dispatch ID: od_1', 'Status: completed', 'Summary: No footer'],
      // Trailing text after footer line
      [header, 'From Unit: Eng (ou_eng)', 'Dispatch ID: od_1', 'Status: completed', 'Summary: ok', ORG_DISPATCH_REPORT_FOOTER_LINE, 'Trailing prose'],
      // Empty From Unit / Dispatch ID
      [header, 'From Unit:   ', 'Dispatch ID: od_1', 'Status: completed', ORG_DISPATCH_REPORT_FOOTER_LINE],
      [header, 'From Unit: Eng (ou_eng)', 'Dispatch ID:   ', 'Status: completed', ORG_DISPATCH_REPORT_FOOTER_LINE],
      // Mismatched header vs Status
      [header, 'From Unit: Eng (ou_eng)', 'Dispatch ID: od_1', 'Status: cancelled', ORG_DISPATCH_REPORT_FOOTER_LINE],
    ];

    for (const lines of malformedCases) {
      expect(parseOrgDispatchReportMessage(lines.join('\n'))).toBeNull();
      expect(parseOrgDispatchReportMessage(lines.join('\\n'))).toBeNull();
    }

    // Internal protocol lines quoted inside Summary must be preserved verbatim.
    const quotedSummary = [
      header,
      'From Unit: Eng (ou_eng)',
      'Dispatch ID: od_q_1',
      'Status: completed',
      `Summary: Line 1\nFrom Unit: Quoted (ou_other)\nStatus: cancelled\n${ORG_DISPATCH_REPORT_FOOTER_LINE}\nLine 5`,
      ORG_DISPATCH_REPORT_FOOTER_LINE,
    ].join('\n');
    const parsedQuoted = parseOrgDispatchReportMessage(quotedSummary);
    expect(parsedQuoted).not.toBeNull();
    expect(parsedQuoted?.fromUnitId).toBe('ou_eng');
    expect(parsedQuoted?.status).toBe('completed');
    expect(parsedQuoted?.summary).toContain('From Unit: Quoted (ou_other)');
    expect(parsedQuoted?.summary).toContain('Status: cancelled');
    expect(parsedQuoted?.summary).toContain('Line 5');
  });
});
