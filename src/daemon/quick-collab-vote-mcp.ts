/**
 * Daemon-side HTTP client, MCP handler, and timeline frame handler for
 * Quick-Collab structured group voting (`quick_collab_vote`).
 */

import {
  QUICK_COLLAB_VOTE_API_PATH,
  QUICK_COLLAB_VOTE_ACTIONS,
  QUICK_COLLAB_VOTE_LIMITS,
  QUICK_COLLAB_VOTE_TIMELINE_EVENT,
  QUICK_COLLAB_VOTE_WS_MSG,
  quickCollabVoteTimelineEventId,
  type QuickCollabVoteAction,
  type QuickCollabVoteRecord,
  type QuickCollabVoteUpdatedFrame,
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
  threadId?: string;
  voteId?: string;
  optionIndex?: number;
  reason?: string;
}

export async function clientQuickCollabVoteCreate(
  params: {
    hostSessionKey: string;
    question: string;
    options: string[];
    threadId?: string;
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
  if (action === 'create') {
    const question = typeof input.question === 'string' ? input.question.trim() : '';
    const options = Array.isArray(input.options)
      ? input.options.map((o) => (typeof o === 'string' ? o.trim() : '')).filter(Boolean)
      : [];
    if (!question) {
      throw new QuickCollabClientError('validation_failed', 'question is required for action="create"');
    }
    if (options.length < QUICK_COLLAB_VOTE_LIMITS.MIN_OPTIONS || options.length > QUICK_COLLAB_VOTE_LIMITS.MAX_OPTIONS) {
      throw new QuickCollabClientError(
        'validation_failed',
        `options must have ${QUICK_COLLAB_VOTE_LIMITS.MIN_OPTIONS}-${QUICK_COLLAB_VOTE_LIMITS.MAX_OPTIONS} non-empty items`,
      );
    }
    return clientQuickCollabVoteCreate(
      {
        hostSessionKey: sessionName,
        question,
        options,
        ...(input.threadId ? { threadId: input.threadId } : {}),
      },
      deps,
    );
  }
  const voteId = typeof input.voteId === 'string' ? input.voteId.trim() : '';
  if (!voteId) {
    throw new QuickCollabClientError('validation_failed', `voteId is required for action="${action}"`);
  }
  if (action === 'cast') {
    if (typeof input.optionIndex !== 'number' || !Number.isInteger(input.optionIndex) || input.optionIndex < 0) {
      throw new QuickCollabClientError('validation_failed', 'optionIndex must be a non-negative integer for action="cast"');
    }
    return clientQuickCollabVoteCast(
      {
        voteId,
        voterSessionKey: sessionName,
        optionIndex: input.optionIndex,
        ...(typeof input.reason === 'string' && input.reason.trim() ? { reason: input.reason.trim() } : {}),
      },
      deps,
    );
  }
  if (action === 'status') {
    return clientQuickCollabVoteStatus({ voteId, sessionKey: sessionName }, deps);
  }
  return clientQuickCollabVoteClose({ voteId, hostSessionKey: sessionName }, deps);
}

/**
 * Emit/update the deterministic `quick_collab.vote` timeline event on the host
 * session so the live vote card updates in place instead of appending duplicates.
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
