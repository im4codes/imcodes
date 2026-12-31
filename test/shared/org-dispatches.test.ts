import { describe, expect, it } from 'vitest';
import {
  ORG_DISPATCH_DERIVED_BADGE,
  ORG_DISPATCH_STATUS,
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
  });
});
