/**
 * Daemon-side HTTP client, MCP handler, and timeline frame handler for
 * Quick-Collab structured group voting (`quick_collab_vote`).
 */

import type { AdvisoryCouncilReviewKind } from '../../shared/advisory-council.js';
import {
  QUICK_COLLAB_VOTE_ACTION,
  QUICK_COLLAB_VOTE_ACTIONS,
  QUICK_COLLAB_VOTE_API_PATH,
  QUICK_COLLAB_VOTE_TIMELINE_EVENT,
  QUICK_COLLAB_VOTE_WS_MSG,
  quickCollabVoteTimelineEventId,
  shouldAcceptQuickCollabVoteSnapshot,
  validateQuickCollabVoteCreateInput,
  validateQuickCollabVoteReason,
  type QuickCollabVoteAction,
  type QuickCollabVoteRecord,
  type QuickCollabVoteUpdatedFrame,
  type QuickCollabVoteVisibility,
} from '../../shared/quick-collab-votes.js';
import { timelineEmitter } from './timeline-emitter.js';
import {
  QuickCollabClientError,
  callQuickCollabMcpApi,
  type QuickCollabDaemonDeps,
} from './quick-collab.js';

export interface QuickCollabVoteMcpDeps {
  daemonDeps?: QuickCollabDaemonDeps & { sharedMachineAuthority?: string | null };
  emitTimeline?: typeof timelineEmitter.emit;
}

export interface QuickCollabVoteMcpInput {
  action: QuickCollabVoteAction;
  question?: string;
  options?: string[];
  visibility?: QuickCollabVoteVisibility;
  reviewKind?: AdvisoryCouncilReviewKind;
  decisionSummary?: string;
  objectiveAnchor?: string;
  timeoutSec?: number;
  threadId?: string;
  includeHost?: boolean;
  voteId?: string;
  optionIndex?: number;
  reason?: string;
}

export async function clientQuickCollabVoteCreate(
  params: {
    hostSessionKey: string;
    question: string;
    options: string[];
    visibility?: QuickCollabVoteVisibility;
    reviewKind?: AdvisoryCouncilReviewKind;
    decisionSummary?: string;
    objectiveAnchor?: string;
    timeoutSec?: number;
    threadId?: string;
    includeHost?: boolean;
  },
  deps?: QuickCollabDaemonDeps & { sharedMachineAuthority?: string | null },
): Promise<{ vote: QuickCollabVoteRecord }> {
  return callQuickCollabMcpApi<{ vote: QuickCollabVoteRecord }>(
    '/create',
    params,
    deps,
    { basePath: QUICK_COLLAB_VOTE_API_PATH, method: 'POST' },
  );
}

export async function clientQuickCollabVoteCast(
  params: {
    voteId: string;
    voterSessionKey: string;
    optionIndex: number;
    reason?: string;
  },
  deps?: QuickCollabDaemonDeps & { sharedMachineAuthority?: string | null },
): Promise<{ vote: QuickCollabVoteRecord }> {
  return callQuickCollabMcpApi<{ vote: QuickCollabVoteRecord }>(
    `/${encodeURIComponent(params.voteId)}/cast`,
    {
      voterSessionKey: params.voterSessionKey,
      optionIndex: params.optionIndex,
      ...(params.reason ? { reason: params.reason } : {}),
    },
    deps,
    { basePath: QUICK_COLLAB_VOTE_API_PATH, method: 'POST' },
  );
}

export async function clientQuickCollabVoteStatus(
  params: { voteId: string; sessionKey: string },
  deps?: QuickCollabDaemonDeps & { sharedMachineAuthority?: string | null },
): Promise<{ vote: QuickCollabVoteRecord }> {
  return callQuickCollabMcpApi<{ vote: QuickCollabVoteRecord }>(
    `/${encodeURIComponent(params.voteId)}?sessionKey=${encodeURIComponent(params.sessionKey)}`,
    undefined,
    deps,
    { basePath: QUICK_COLLAB_VOTE_API_PATH, method: 'GET' },
  );
}

export async function clientQuickCollabVoteClose(
  params: { voteId: string; hostSessionKey: string },
  deps?: QuickCollabDaemonDeps & { sharedMachineAuthority?: string | null },
): Promise<{ vote: QuickCollabVoteRecord }> {
  return callQuickCollabMcpApi<{ vote: QuickCollabVoteRecord }>(
    `/${encodeURIComponent(params.voteId)}/close`,
    { hostSessionKey: params.hostSessionKey },
    deps,
    { basePath: QUICK_COLLAB_VOTE_API_PATH, method: 'POST' },
  );
}

export async function executeQuickCollabVoteMcp(
  sessionName: string,
  input: QuickCollabVoteMcpInput,
  deps?: QuickCollabDaemonDeps & { sharedMachineAuthority?: string | null },
): Promise<{ vote: QuickCollabVoteRecord }> {
  const action = input.action;
  if (!(QUICK_COLLAB_VOTE_ACTIONS as readonly string[]).includes(action)) {
    throw new QuickCollabClientError('validation_failed', `Unsupported vote action: ${String(action)}`);
  }
  if (action === QUICK_COLLAB_VOTE_ACTION.CREATE) {
    const validated = validateQuickCollabVoteCreateInput({
      question: input.question,
      options: input.options,
      visibility: input.visibility,
      reviewKind: input.reviewKind,
      decisionSummary: input.decisionSummary,
      objectiveAnchor: input.objectiveAnchor,
      timeoutSec: input.timeoutSec,
    });
    if (!validated.ok) {
      throw new QuickCollabClientError('validation_failed', validated.message);
    }
    if (input.includeHost !== undefined && typeof input.includeHost !== 'boolean') {
      throw new QuickCollabClientError('validation_failed', 'includeHost must be a boolean for action="create"');
    }
    return clientQuickCollabVoteCreate(
      {
        hostSessionKey: sessionName,
        question: validated.question,
        options: validated.options,
        ...(input.visibility !== undefined && input.visibility !== null ? { visibility: validated.visibility } : {}),
        ...(input.reviewKind !== undefined ? { reviewKind: validated.reviewKind } : {}),
        ...(validated.decisionSummary ? { decisionSummary: validated.decisionSummary } : {}),
        ...(validated.objectiveAnchor ? { objectiveAnchor: validated.objectiveAnchor } : {}),
        ...(input.timeoutSec !== undefined ? { timeoutSec: validated.timeoutSec ?? undefined } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.includeHost !== undefined ? { includeHost: input.includeHost } : {}),
      },
      deps,
    );
  }
  const voteId = typeof input.voteId === 'string' ? input.voteId.trim() : '';
  if (!voteId) {
    throw new QuickCollabClientError('validation_failed', `voteId is required for action="${action}"`);
  }
  if (action === QUICK_COLLAB_VOTE_ACTION.CAST) {
    if (typeof input.optionIndex !== 'number' || !Number.isInteger(input.optionIndex) || input.optionIndex < 0) {
      throw new QuickCollabClientError('validation_failed', 'optionIndex must be a non-negative integer for action="cast"');
    }
    const reasonRes = validateQuickCollabVoteReason(input.reason, { required: true });
    if (!reasonRes.ok) {
      throw new QuickCollabClientError('validation_failed', reasonRes.message);
    }
    return clientQuickCollabVoteCast(
      {
        voteId,
        voterSessionKey: sessionName,
        optionIndex: input.optionIndex,
        ...(reasonRes.reason ? { reason: reasonRes.reason } : {}),
      },
      deps,
    );
  }
  if (action === QUICK_COLLAB_VOTE_ACTION.STATUS) {
    return clientQuickCollabVoteStatus({ voteId, sessionKey: sessionName }, deps);
  }
  return clientQuickCollabVoteClose({ voteId, hostSessionKey: sessionName }, deps);
}

const MAX_TRACKED_VOTES = 500;
const latestVoteSnapshots = new Map<string, QuickCollabVoteRecord>();

export function __resetQuickCollabVoteSnapshotsForTests(): void {
  latestVoteSnapshots.clear();
}

/**
 * Emit/update the deterministic `quick_collab.vote` timeline event on the host
 * session so the live vote card updates in place instead of appending duplicates.
 * Drops stale/out-of-order snapshots via the shared monotonic guard.
 */
export function handleQuickCollabVoteUpdatedFrame(
  msg: unknown,
  deps?: QuickCollabVoteMcpDeps,
): boolean {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  const frame = msg as Partial<QuickCollabVoteUpdatedFrame>;
  const vote = frame.vote;
  if (
    frame.type !== QUICK_COLLAB_VOTE_WS_MSG
    || !vote
    || typeof vote.id !== 'string'
    || !vote.id.trim()
    || typeof vote.hostSessionKey !== 'string'
    || !vote.hostSessionKey.trim()
  ) {
    return false;
  }
  const previous = latestVoteSnapshots.get(vote.id);
  if (!shouldAcceptQuickCollabVoteSnapshot(previous, vote)) {
    return false;
  }
  latestVoteSnapshots.delete(vote.id);
  latestVoteSnapshots.set(vote.id, vote);
  if (latestVoteSnapshots.size > MAX_TRACKED_VOTES) {
    const oldestKey = latestVoteSnapshots.keys().next().value;
    if (oldestKey !== undefined) latestVoteSnapshots.delete(oldestKey);
  }

  const emitFn = deps?.emitTimeline ?? timelineEmitter.emit.bind(timelineEmitter);
  emitFn(
    vote.hostSessionKey,
    QUICK_COLLAB_VOTE_TIMELINE_EVENT,
    {
      vote,
      displayOnly: true,
      memoryExcluded: true,
    },
    {
      source: 'daemon',
      confidence: 'high',
      eventId: quickCollabVoteTimelineEventId(vote.id),
    },
  );
  return true;
}
