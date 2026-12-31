import { describe, expect, it } from 'vitest';
import {
  ORG_DISPATCH_DERIVED_BADGE,
  ORG_DISPATCH_MAX_ID_CHARS,
  ORG_DISPATCH_STATUS,
  buildOrgDispatchDeliveryKey,
  deriveOrgDispatchDisplayState,
  formatOrgDispatchEnvelope,
  isOrgDispatchStatus,
  isOrgDispatchTerminalStatus,
  parseOrgDispatchEnvelope,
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
});
