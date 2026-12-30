import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QUICK_COLLAB_ADD_APPROVAL_LIMITS,
  QUICK_COLLAB_ADD_APPROVAL_STATUS,
  QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT,
  QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
  formatQuickCollabAddApprovalDecisionNotice,
  hasRenderableQuickCollabAddApprovalPayload,
  quickCollabAddApprovalTimelineEventId,
  shouldAcceptQuickCollabAddApprovalSnapshot,
  validateQuickCollabAddApprovalReason,
  type QuickCollabAddApprovalRecord,
} from '../../shared/quick-collab-approvals.js';
import {
  __resetQuickCollabAddApprovalSnapshotsForTests,
  handleQuickCollabAddApprovalUpdatedFrame,
} from '../../src/daemon/quick-collab-approval-mcp.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';

function makeApproval(overrides?: Partial<QuickCollabAddApprovalRecord>): QuickCollabAddApprovalRecord {
  return {
    id: 'qcaa_1',
    hostServerId: 'srv-1',
    hostServerName: 'server-one',
    hostSessionKey: 'deck_cd_brain',
    hostLabel: 'CD Brain',
    targetServerId: 'srv-2',
    targetServerName: 'server-two',
    targetSessionKey: 'deck_ops_brain',
    targetKind: 'main',
    targetProjectName: 'ops',
    targetLabel: 'Ops Brain',
    customAlias: 'ops-peer',
    reason: 'Need ops latency input',
    status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING,
    version: 1,
    createdAt: 1000,
    updatedAt: 1000,
    expiresAt: 1000 + QUICK_COLLAB_ADD_APPROVAL_LIMITS.TTL_MS,
    decidedAt: null,
    decidedBy: null,
    ...overrides,
  };
}

describe('quick-collab approval daemon frame handler & shared guards', () => {
  beforeEach(() => {
    __resetQuickCollabAddApprovalSnapshotsForTests();
  });

  it('validates approval reason limits and renderable payload checks', () => {
    expect(validateQuickCollabAddApprovalReason(undefined)).toEqual({ ok: true, reason: null });
    expect(validateQuickCollabAddApprovalReason('   ')).toEqual({ ok: true, reason: null });
    expect(validateQuickCollabAddApprovalReason('需要运维协助排查')).toEqual({ ok: true, reason: '需要运维协助排查' });
    expect(validateQuickCollabAddApprovalReason('r'.repeat(240))).toEqual({ ok: true, reason: 'r'.repeat(240) });
    expect(validateQuickCollabAddApprovalReason('r'.repeat(241)).ok).toBe(false);
    expect(validateQuickCollabAddApprovalReason(123).ok).toBe(false);

    expect(hasRenderableQuickCollabAddApprovalPayload({ approval: makeApproval() })).toBe(true);
    expect(hasRenderableQuickCollabAddApprovalPayload({ approval: { id: 'x' } })).toBe(false);
    expect(hasRenderableQuickCollabAddApprovalPayload(null)).toBe(false);
  });

  it('enforces monotonic snapshot ordering and emits deterministic displayOnly/memoryExcluded timeline events', () => {
    const emitTimeline = vi.fn();
    const pendingV1 = makeApproval({ version: 1, status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING });
    const approvedV2 = makeApproval({
      version: 2,
      status: QUICK_COLLAB_ADD_APPROVAL_STATUS.APPROVED,
      updatedAt: 2000,
      decidedAt: 2000,
      decidedBy: 'u-1',
    });
    const stalePendingV1 = makeApproval({ version: 1, status: QUICK_COLLAB_ADD_APPROVAL_STATUS.PENDING, updatedAt: 9999 });

    expect(handleQuickCollabAddApprovalUpdatedFrame({
      type: QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
      approval: pendingV1,
    }, { emitTimeline })).toBe(true);
    expect(emitTimeline).toHaveBeenCalledTimes(1);
    expect(emitTimeline).toHaveBeenLastCalledWith(
      'deck_cd_brain',
      QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT,
      {
        approval: pendingV1,
        displayOnly: true,
        memoryExcluded: true,
      },
      {
        source: 'daemon',
        confidence: 'high',
        eventId: quickCollabAddApprovalTimelineEventId('qcaa_1'),
      },
    );

    // Approved v2 updates the same deterministic eventId in place.
    expect(handleQuickCollabAddApprovalUpdatedFrame({
      type: QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
      approval: approvedV2,
    }, { emitTimeline })).toBe(true);
    expect(emitTimeline).toHaveBeenCalledTimes(2);
    expect(emitTimeline.mock.calls[1]?.[3]?.eventId).toBe(quickCollabAddApprovalTimelineEventId('qcaa_1'));

    // Stale pending v1 MUST be dropped so a decided card never reverts.
    expect(shouldAcceptQuickCollabAddApprovalSnapshot(approvedV2, stalePendingV1)).toBe(false);
    expect(handleQuickCollabAddApprovalUpdatedFrame({
      type: QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
      approval: stalePendingV1,
    }, { emitTimeline })).toBe(false);
    expect(emitTimeline).toHaveBeenCalledTimes(2);

    // Invalid frames ignored safely.
    expect(handleQuickCollabAddApprovalUpdatedFrame({ type: 'wrong', approval: pendingV1 }, { emitTimeline })).toBe(false);
    expect(handleQuickCollabAddApprovalUpdatedFrame({ type: QUICK_COLLAB_ADD_APPROVAL_WS_MSG, approval: {} }, { emitTimeline })).toBe(false);
  });

  it('formats distinct decision notices for approved, rejected, and expired approvals', () => {
    expect(formatQuickCollabAddApprovalDecisionNotice(makeApproval({ status: 'approved' })))
      .toContain('ready to @-mention');
    expect(formatQuickCollabAddApprovalDecisionNotice(makeApproval({ status: 'rejected' })))
      .toContain('session_create(kind="sub"');
    expect(formatQuickCollabAddApprovalDecisionNotice(makeApproval({ status: 'expired' })))
      .toContain('expired without user approval');
  });

  it('forwards includeExternal and reason through MCP handlers and surfaces pendingApproval=true cleanly', async () => {
    const listSpy = vi.fn(async () => ({ agents: [] }));
    const addSpy = vi.fn(async () => ({
      pendingApproval: true,
      approval: makeApproval(),
      message: 'Human approval requested',
    }));
    const handlers = createMemoryMcpToolHandlers(
      { userId: 'u-1', sessionName: 'deck_cd_brain' },
      { quickCollabDeps: { list: listSpy, add: addSpy } },
    );

    await handlers.quick_collab_list({ includeCandidates: true, includeExternal: true });
    expect(listSpy).toHaveBeenCalledWith(
      { hostSessionKey: 'deck_cd_brain', includeCandidates: true, includeExternal: true },
      expect.anything(),
    );

    const res = await handlers.quick_collab_add({
      targetSessionKey: 'deck_ops_brain',
      targetServerId: 'srv-2',
      reason: 'Need ops latency input',
    });
    expect(addSpy).toHaveBeenCalledWith(
      {
        hostSessionKey: 'deck_cd_brain',
        targetSessionKey: 'deck_ops_brain',
        targetServerId: 'srv-2',
        reason: 'Need ops latency input',
      },
      expect.anything(),
    );
    expect(res).toMatchObject({
      status: 'ok',
      pendingApproval: true,
      approval: { id: 'qcaa_1', status: 'pending' },
      message: 'Human approval requested',
    });
  });
});
