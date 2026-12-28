/**
 * Quick-Collab structured group voting protocol shared across daemon, server, and web.
 */

export const QUICK_COLLAB_VOTE_API_PATH = '/api/quick-collab/votes' as const;
export const QUICK_COLLAB_VOTE_MCP_TOOL = 'quick_collab_vote' as const;
export const QUICK_COLLAB_VOTE_TIMELINE_EVENT = 'quick_collab.vote' as const;
export const QUICK_COLLAB_VOTE_WS_MSG = 'quick_collab.vote_updated' as const;

export const QUICK_COLLAB_VOTE_STATUS = Object.freeze({
  OPEN: 'open',
  CLOSED: 'closed',
} as const);
export type QuickCollabVoteStatus =
  (typeof QUICK_COLLAB_VOTE_STATUS)[keyof typeof QUICK_COLLAB_VOTE_STATUS];

export const QUICK_COLLAB_VOTE_ACTIONS = Object.freeze([
  'create',
  'cast',
  'status',
  'close',
] as const);
export type QuickCollabVoteAction = (typeof QUICK_COLLAB_VOTE_ACTIONS)[number];

export const QUICK_COLLAB_VOTE_LIMITS = Object.freeze({
  MIN_OPTIONS: 2,
  MAX_OPTIONS: 8,
  MAX_QUESTION_CHARS: 300,
  MAX_OPTION_CHARS: 120,
  MAX_REASON_CHARS: 240,
} as const);

export const QUICK_COLLAB_VOTE_ERRORS = Object.freeze({
  INVALID_REQUEST: 'quick_collab_vote_invalid_request',
  NOT_FOUND: 'quick_collab_vote_not_found',
  FORBIDDEN: 'quick_collab_vote_forbidden',
  CLOSED: 'vote_closed',
  NO_ELIGIBLE_VOTERS: 'quick_collab_vote_no_eligible_voters',
} as const);
export type QuickCollabVoteErrorCode =
  (typeof QUICK_COLLAB_VOTE_ERRORS)[keyof typeof QUICK_COLLAB_VOTE_ERRORS];

export interface QuickCollabVoteVoter {
  voterKey: string;
  serverId: string;
  sessionKey: string;
  alias: string;
  isHuman?: boolean;
}

export interface QuickCollabVoteBallot {
  voterKey: string;
  alias: string;
  optionIndex: number;
  reason?: string;
  isHuman: boolean;
  votedAt: number;
}

export interface QuickCollabVoteOptionTally {
  index: number;
  label: string;
  count: number;
  percent: number;
  ballots: QuickCollabVoteBallot[];
}

export interface QuickCollabVoteTally {
  totalVotes: number;
  eligibleCount: number;
  eligibleVotedCount: number;
  options: QuickCollabVoteOptionTally[];
  winnerIndex: number | null;
  isTie: boolean;
  allEligibleVoted: boolean;
}

export interface QuickCollabVoteRecord {
  id: string;
  threadId: string | null;
  hostServerId: string;
  hostSessionKey: string;
  question: string;
  options: string[];
  eligibleVoters: QuickCollabVoteVoter[];
  ballots: QuickCollabVoteBallot[];
  status: QuickCollabVoteStatus;
  winnerIndex: number | null;
  createdAt: number;
  closedAt: number | null;
  tally: QuickCollabVoteTally;
}

export interface QuickCollabVoteUpdatedFrame {
  type: typeof QUICK_COLLAB_VOTE_WS_MSG;
  vote: QuickCollabVoteRecord;
}

export function quickCollabVoteTimelineEventId(voteId: string): string {
  return `quick-collab-vote:${voteId}`;
}

export function quickCollabVoteVoterKey(serverId: string, sessionKey: string): string {
  return `${serverId}/${sessionKey}`;
}

export function quickCollabVoteOwnerKey(userId: string): string {
  return `owner:${userId}`;
}

export function quickCollabVoteWakeupBatchId(voteId: string): string {
  return `wakeup:vote:${voteId}`;
}

export function computeQuickCollabVoteTally(
  options: readonly string[],
  ballots: readonly QuickCollabVoteBallot[],
  eligibleVoters: readonly QuickCollabVoteVoter[],
  status: QuickCollabVoteStatus,
): QuickCollabVoteTally {
  const buckets: QuickCollabVoteBallot[][] = options.map(() => []);
  const eligibleKeys = new Set(eligibleVoters.map((v) => v.voterKey));
  const votedEligibleKeys = new Set<string>();

  for (const ballot of ballots) {
    if (!Number.isInteger(ballot.optionIndex) || ballot.optionIndex < 0 || ballot.optionIndex >= options.length) {
      continue;
    }
    buckets[ballot.optionIndex]!.push(ballot);
    if (eligibleKeys.has(ballot.voterKey)) {
      votedEligibleKeys.add(ballot.voterKey);
    }
  }

  const totalVotes = buckets.reduce((sum, list) => sum + list.length, 0);
  const optionTallies: QuickCollabVoteOptionTally[] = options.map((label, index) => {
    const optBallots = buckets[index]!;
    const count = optBallots.length;
    const percent = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
    return { index, label, count, percent, ballots: optBallots };
  });

  let maxCount = 0;
  let winnerIndices: number[] = [];
  for (const opt of optionTallies) {
    if (opt.count > maxCount) {
      maxCount = opt.count;
      winnerIndices = [opt.index];
    } else if (opt.count > 0 && opt.count === maxCount) {
      winnerIndices.push(opt.index);
    }
  }

  const isTie = maxCount > 0 && winnerIndices.length > 1;
  const winnerIndex = status === QUICK_COLLAB_VOTE_STATUS.CLOSED && maxCount > 0 && winnerIndices.length === 1
    ? winnerIndices[0]!
    : null;
  const eligibleCount = eligibleVoters.length;
  const eligibleVotedCount = votedEligibleKeys.size;
  const allEligibleVoted = eligibleCount > 0 && eligibleVotedCount >= eligibleCount;

  return {
    totalVotes,
    eligibleCount,
    eligibleVotedCount,
    options: optionTallies,
    winnerIndex,
    isTie,
    allEligibleVoted,
  };
}

export function formatQuickCollabVotePrompt(input: {
  voteId: string;
  question: string;
  options: readonly string[];
}): string {
  const lines = [
    `[Quick-Collab Vote] ${input.question}`,
    `voteId: ${input.voteId}`,
    'Options:',
    ...input.options.map((opt, idx) => `${idx}: ${opt}`),
    '',
    `Please vote with ${QUICK_COLLAB_VOTE_MCP_TOOL}(action="cast", voteId=${JSON.stringify(input.voteId)}, optionIndex=<0-${input.options.length - 1}>, reason="<optional brief reason>").`,
  ];
  return lines.join('\n');
}

export function formatQuickCollabVoteSummary(
  vote: QuickCollabVoteRecord,
  options?: { closedByOwner?: boolean },
): string {
  const { tally } = vote;
  const header = options?.closedByOwner
    ? `[Quick-Collab Vote Closed by Owner] ${vote.question}`
    : `[Quick-Collab Vote Completed] ${vote.question}`;
  const outcome = tally.totalVotes === 0
    ? 'Outcome: No votes cast.'
    : tally.isTie
      ? 'Outcome: Tie.'
      : tally.winnerIndex !== null && vote.options[tally.winnerIndex] !== undefined
        ? `Outcome: Winner is [${tally.winnerIndex}] ${vote.options[tally.winnerIndex]}.`
        : 'Outcome: Closed.';

  const lines: string[] = [
    header,
    `voteId: ${vote.id}`,
    outcome,
    `Total votes: ${tally.totalVotes} (eligible voted: ${tally.eligibleVotedCount}/${tally.eligibleCount})`,
    'Tally:',
  ];
  for (const opt of tally.options) {
    lines.push(`- [${opt.index}] ${opt.label}: ${opt.count} (${opt.percent}%)`);
    for (const ballot of opt.ballots) {
      const tag = ballot.isHuman ? 'human' : 'agent';
      const reasonPart = ballot.reason ? ` — ${ballot.reason}` : '';
      lines.push(`  • ${ballot.alias} (${tag})${reasonPart}`);
    }
  }
  lines.push('Please summarize the final vote result and key rationales for the user.');
  return lines.join('\n');
}
