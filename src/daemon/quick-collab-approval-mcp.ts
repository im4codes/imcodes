/**
 * Daemon handler for `quick_collab.add_approval_updated` WS frames.
 *
 * Emits/updates a deterministic `quick_collab.add_approval` timeline event on
 * the host session so approval cards update in place without duplicates, while
 * enforcing monotonic version ordering across pods/reconnects.
 */
import {
  QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT,
  QUICK_COLLAB_ADD_APPROVAL_WS_MSG,
  hasRenderableQuickCollabAddApprovalPayload,
  quickCollabAddApprovalTimelineEventId,
  shouldAcceptQuickCollabAddApprovalSnapshot,
  type QuickCollabAddApprovalRecord,
  type QuickCollabAddApprovalUpdatedFrame,
} from '../../shared/quick-collab-approvals.js';
import { timelineEmitter } from './timeline-emitter.js';

const MAX_TRACKED_APPROVALS = 500;
const latestApprovalSnapshots = new Map<string, QuickCollabAddApprovalRecord>();

export function __resetQuickCollabAddApprovalSnapshotsForTests(): void {
  latestApprovalSnapshots.clear();
}

export interface QuickCollabApprovalTimelineDeps {
  emitTimeline?: (
    sessionName: string,
    type: typeof QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT,
    payload: Record<string, unknown>,
    meta?: { source: 'daemon'; confidence: 'high'; eventId?: string },
  ) => unknown;
}

export function handleQuickCollabAddApprovalUpdatedFrame(
  msg: unknown,
  deps?: QuickCollabApprovalTimelineDeps,
): boolean {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  const frame = msg as Partial<QuickCollabAddApprovalUpdatedFrame>;
  if (
    frame.type !== QUICK_COLLAB_ADD_APPROVAL_WS_MSG
    || !hasRenderableQuickCollabAddApprovalPayload({ approval: frame.approval })
  ) {
    return false;
  }
  const approval = frame.approval as QuickCollabAddApprovalRecord;
  const previous = latestApprovalSnapshots.get(approval.id);
  if (!shouldAcceptQuickCollabAddApprovalSnapshot(previous, approval)) {
    return false;
  }
  latestApprovalSnapshots.delete(approval.id);
  latestApprovalSnapshots.set(approval.id, approval);
  if (latestApprovalSnapshots.size > MAX_TRACKED_APPROVALS) {
    const oldestKey = latestApprovalSnapshots.keys().next().value;
    if (oldestKey !== undefined) latestApprovalSnapshots.delete(oldestKey);
  }

  const emitFn = deps?.emitTimeline ?? timelineEmitter.emit.bind(timelineEmitter);
  emitFn(
    approval.hostSessionKey,
    QUICK_COLLAB_ADD_APPROVAL_TIMELINE_EVENT,
    {
      approval,
      displayOnly: true,
      memoryExcluded: true,
    },
    {
      source: 'daemon',
      confidence: 'high',
      eventId: quickCollabAddApprovalTimelineEventId(approval.id),
    },
  );
  return true;
}
