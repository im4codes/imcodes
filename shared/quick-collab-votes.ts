import {
  ADVISORY_COUNCIL_ANCHOR_MAX_CHARS,
  ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY,
  ADVISORY_COUNCIL_REVIEW_KIND,
  ADVISORY_COUNCIL_REVIEW_KINDS,
  ADVISORY_COUNCIL_SUMMARY_MAX_CHARS,
  ADVISORY_COUNCIL_VOTE_VISIBILITY,
  resolveAdvisoryCouncilTimeoutSec,
  type AdvisoryCouncilOutcome,
  type AdvisoryCouncilReviewKind,
  type AdvisoryCouncilVoteVisibility,
} from './advisory-council.js';

/**
 * Quick-Collab structured group voting protocol shared across daemon, server, and web.
 */

export const QUICK_COLLAB_VOTE_API_PATH = '/api/quick-collab/votes' as const;
export const QUICK_COLLAB_VOTE_MCP_TOOL = 'quick_collab_vote' as const;
export const QUICK_COLLAB_VOTE_TIMELINE_EVENT = 'quick_collab.vote' as const;
export const QUICK_COLLAB_VOTE_WS_MSG = 'quick_collab.vote_updated' as const;
export const QUICK_COLLAB_VOTE_PROMPT_PREFIX = '[Quick-Collab Vote]' as const;

const NEW_HEADER_VOTE_ID_RE = /^\[Quick-Collab Vote\][ \t]+voteId:[ \t]*(qcv_[A-Za-z0-9_-]+)[ \t]*\r?\nQuestion:/i;
const LEGACY_VOTE_ID_BEFORE_OPTIONS_RE = /(?:^|\r?\n)voteId:[ \t]*(qcv_[A-Za-z0-9_-]+)[ \t]*\r?\nOptions:[ \t]*(?:\r?\n|$)/gi;
const LEGACY_STANDALONE_VOTE_ID_RE = /(?:^|\r?\n)voteId:[ \t]*(qcv_[A-Za-z0-9_-]+)[ \t]*(?:\r?\n|$)/gi;
const REASON_EDGE_NON_CONTENT_RE = /^[\s\p{P}\p{S}\p{Cf}]+|[\s\p{P}\p{S}\p{Cf}]+$/gu;
const RUBBER_STAMP_REASONS = new Set([
  'ok',
  'okay',
  'yes',
  'no',
  'agree',
  'agreed',
  'i agree',
  'disagree',
  'lgtm',
  'sgtm',
  'sounds good',
  'no objection',
  'no objections',
  'fine',
  'good',
  'confirmed',
  'ack',
  'acks',
  'pass',
  'approve',
  'approved',
  'reject',
  'rejected',
  'same',
  'same here',
  'ditto',
  '+1',
  '-1',
  '同意',
  '赞成',
  '贊成',
  '赞同',
  '贊同',
  '通过',
  '通過',
  '反对',
  '反對',
  '不同意',
  '同上',
  '无异议',
  '無異議',
  '没异议',
  '沒異議',
  '没意见',
  '沒意見',
  '没问题',
  '沒問題',
  '可以',
  '好的',
  '好',
  '行',
  '支持',
  '附议',
  '附議',
  '确认',
  '確認',
  '收到',
  '了解',
  '同意上述',
  '同意以上',
]);

export const QUICK_COLLAB_VOTE_STATUS = Object.freeze({
  OPEN: 'open',
  CLOSED: 'closed',
} as const);
export type QuickCollabVoteStatus =
  (typeof QUICK_COLLAB_VOTE_STATUS)[keyof typeof QUICK_COLLAB_VOTE_STATUS];

export const QUICK_COLLAB_VOTE_ACTION = Object.freeze({
  CREATE: 'create',
  CAST: 'cast',
  STATUS: 'status',
  CLOSE: 'close',
} as const);
export type QuickCollabVoteAction =
  (typeof QUICK_COLLAB_VOTE_ACTION)[keyof typeof QUICK_COLLAB_VOTE_ACTION];

export const QUICK_COLLAB_VOTE_ACTIONS = Object.freeze([
  QUICK_COLLAB_VOTE_ACTION.CREATE,
  QUICK_COLLAB_VOTE_ACTION.CAST,
  QUICK_COLLAB_VOTE_ACTION.STATUS,
  QUICK_COLLAB_VOTE_ACTION.CLOSE,
] as const);

export const QUICK_COLLAB_VOTE_VISIBILITY = ADVISORY_COUNCIL_VOTE_VISIBILITY;
export type QuickCollabVoteVisibility = AdvisoryCouncilVoteVisibility;

export const QUICK_COLLAB_VOTE_VISIBILITIES = Object.freeze([
  QUICK_COLLAB_VOTE_VISIBILITY.BLIND,
  QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC,
] as const);

export const DEFAULT_QUICK_COLLAB_VOTE_VISIBILITY: QuickCollabVoteVisibility =
  ADVISORY_COUNCIL_DEFAULT_VISIBILITY;

export function normalizeQuickCollabVoteVisibility(raw: unknown): QuickCollabVoteVisibility {
  return raw === QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC
    ? QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC
    : DEFAULT_QUICK_COLLAB_VOTE_VISIBILITY;
}

export function validateQuickCollabVoteVisibility(
  raw: unknown,
):
  | { ok: true; visibility: QuickCollabVoteVisibility }
  | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, visibility: DEFAULT_QUICK_COLLAB_VOTE_VISIBILITY };
  }
  if (raw === QUICK_COLLAB_VOTE_VISIBILITY.BLIND || raw === QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC) {
    return { ok: true, visibility: raw };
  }
  return { ok: false, message: 'visibility must be "blind" or "public"' };
}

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
  abstentionCount?: number;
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
  visibility?: QuickCollabVoteVisibility;
  reviewKind?: AdvisoryCouncilReviewKind;
  decisionSummary?: string | null;
  objectiveAnchor?: string | null;
  timeoutAt?: number | null;
  councilOutcome?: AdvisoryCouncilOutcome | null;
  winnerIndex: number | null;
  version?: number;
  createdAt: number;
  closedAt: number | null;
  blindRedacted?: boolean;
  tally: QuickCollabVoteTally;
}

export interface QuickCollabVoteUpdatedFrame {
  type: typeof QUICK_COLLAB_VOTE_WS_MSG;
  vote: QuickCollabVoteRecord;
}

export function hasRenderableQuickCollabVotePayload(
  payload: unknown,
): payload is { vote: QuickCollabVoteRecord } {
  if (!payload || typeof payload !== 'object') return false;
  const vote = (payload as { vote?: unknown }).vote;
  if (!vote || typeof vote !== 'object') return false;
  const id = (vote as { id?: unknown }).id;
  return typeof id === 'string' && id.trim().length > 0;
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

export function extractQuickCollabVoteIdFromPrompt(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(QUICK_COLLAB_VOTE_PROMPT_PREFIX)) return null;
  const newHeaderMatch = NEW_HEADER_VOTE_ID_RE.exec(trimmed);
  if (newHeaderMatch?.[1]) return newHeaderMatch[1];

  // Legacy format fallback: `[Quick-Collab Vote] <question>\nvoteId: <id>\nOptions:`.
  // Prefer the last `voteId:` line immediately preceding `Options:` so quoted IDs in free-text question cannot spoof it.
  let legacyMatch: RegExpExecArray | null = null;
  let lastBeforeOptions: string | null = null;
  LEGACY_VOTE_ID_BEFORE_OPTIONS_RE.lastIndex = 0;
  while ((legacyMatch = LEGACY_VOTE_ID_BEFORE_OPTIONS_RE.exec(trimmed)) !== null) {
    if (legacyMatch[1]) lastBeforeOptions = legacyMatch[1];
  }
  if (lastBeforeOptions) return lastBeforeOptions;

  let lastStandalone: string | null = null;
  LEGACY_STANDALONE_VOTE_ID_RE.lastIndex = 0;
  while ((legacyMatch = LEGACY_STANDALONE_VOTE_ID_RE.exec(trimmed)) !== null) {
    if (legacyMatch[1]) lastStandalone = legacyMatch[1];
  }
  return lastStandalone;
}

/**
 * Redact other voters' selections and reasons while a blind vote is still `open`.
 * Public votes and closed votes are returned unredacted with `blindRedacted: false`.
 * Preserves progress counts (`totalVotes`, `eligibleCount`, `eligibleVotedCount`)
 * and the caller's own ballot so agents can verify their vote landed without
 * observing peer choices before reveal.
 */
export function redactQuickCollabVoteForBlindViewer(
  vote: QuickCollabVoteRecord,
  viewerVoterKey: string,
): QuickCollabVoteRecord {
  const normalized = normalizeQuickCollabVoteRecord(vote);
  if (
    normalized.visibility === QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC
    || normalized.status !== QUICK_COLLAB_VOTE_STATUS.OPEN
  ) {
    return { ...normalized, blindRedacted: false };
  }
  const ownBallots = normalized.ballots.filter((b) => b.voterKey === viewerVoterKey);
  return {
    ...normalized,
    ballots: ownBallots,
    winnerIndex: null,
    blindRedacted: true,
    tally: {
      totalVotes: normalized.tally.totalVotes,
      eligibleCount: normalized.tally.eligibleCount,
      eligibleVotedCount: normalized.tally.eligibleVotedCount,
      options: normalized.tally.options.map((opt) => ({
        index: opt.index,
        label: opt.label,
        count: 0,
        percent: 0,
        ballots: [],
      })),
      winnerIndex: null,
      isTie: false,
      allEligibleVoted: false,
    },
  };
}

function codePointLength(value: string): number {
  return [...value].length;
}

export function normalizeQuickCollabVoteReviewKind(raw: unknown): AdvisoryCouncilReviewKind {
  return raw === ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL
    ? ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL
    : ADVISORY_COUNCIL_REVIEW_KIND.GENERAL;
}

export function validateQuickCollabVoteCreateInput(input: {
  question: unknown;
  options: unknown;
  visibility?: unknown;
  reviewKind?: unknown;
  decisionSummary?: unknown;
  objectiveAnchor?: unknown;
  timeoutSec?: unknown;
}):
  | {
      ok: true;
      question: string;
      options: string[];
      visibility: QuickCollabVoteVisibility;
      reviewKind?: AdvisoryCouncilReviewKind;
      decisionSummary?: string | null;
      objectiveAnchor?: string | null;
      timeoutSec?: number | null;
    }
  | { ok: false; message: string } {
  const visibilityRes = validateQuickCollabVoteVisibility(input.visibility);
  if (!visibilityRes.ok) {
    return visibilityRes;
  }
  let reviewKind: AdvisoryCouncilReviewKind = ADVISORY_COUNCIL_REVIEW_KIND.GENERAL;
  if (input.reviewKind !== undefined && input.reviewKind !== null) {
    if (
      typeof input.reviewKind !== 'string'
      || !(ADVISORY_COUNCIL_REVIEW_KINDS as readonly string[]).includes(input.reviewKind)
    ) {
      return { ok: false, message: 'reviewKind must be "general" or "council"' };
    }
    reviewKind = input.reviewKind as AdvisoryCouncilReviewKind;
  }
  let decisionSummary: string | null = null;
  if (input.decisionSummary !== undefined && input.decisionSummary !== null) {
    if (typeof input.decisionSummary !== 'string') {
      return { ok: false, message: 'decisionSummary must be a string' };
    }
    const trimmedSummary = input.decisionSummary.trim();
    if (codePointLength(trimmedSummary) > ADVISORY_COUNCIL_SUMMARY_MAX_CHARS) {
      return {
        ok: false,
        message: `decisionSummary must be at most ${ADVISORY_COUNCIL_SUMMARY_MAX_CHARS} characters`,
      };
    }
    decisionSummary = trimmedSummary || null;
  }
  let objectiveAnchor: string | null = null;
  if (input.objectiveAnchor !== undefined && input.objectiveAnchor !== null) {
    if (typeof input.objectiveAnchor !== 'string') {
      return { ok: false, message: 'objectiveAnchor must be a string' };
    }
    const trimmedAnchor = input.objectiveAnchor.trim();
    if (codePointLength(trimmedAnchor) > ADVISORY_COUNCIL_ANCHOR_MAX_CHARS) {
      return {
        ok: false,
        message: `objectiveAnchor must be at most ${ADVISORY_COUNCIL_ANCHOR_MAX_CHARS} characters`,
      };
    }
    objectiveAnchor = trimmedAnchor || null;
  }
  let timeoutSec: number | null = null;
  if (reviewKind === ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL) {
    const timeoutRes = resolveAdvisoryCouncilTimeoutSec(
      input.timeoutSec ?? ADVISORY_COUNCIL_DEFAULT_TIMEOUT_SEC,
    );
    if (!timeoutRes.ok) return timeoutRes;
    timeoutSec = timeoutRes.timeoutSec;
  } else if (input.timeoutSec !== undefined && input.timeoutSec !== null) {
    return { ok: false, message: 'timeoutSec is only supported for council votes' };
  }
  if (typeof input.question !== 'string') {
    return { ok: false, message: 'question is required' };
  }
  const question = input.question.trim();
  const questionLen = codePointLength(question);
  if (questionLen === 0) {
    return { ok: false, message: 'question is required' };
  }
  if (questionLen > QUICK_COLLAB_VOTE_LIMITS.MAX_QUESTION_CHARS) {
    return {
      ok: false,
      message: `question must be at most ${QUICK_COLLAB_VOTE_LIMITS.MAX_QUESTION_CHARS} characters`,
    };
  }
  if (!Array.isArray(input.options)) {
    return {
      ok: false,
      message: `options must contain ${QUICK_COLLAB_VOTE_LIMITS.MIN_OPTIONS}-${QUICK_COLLAB_VOTE_LIMITS.MAX_OPTIONS} non-empty items`,
    };
  }
  if (
    input.options.length < QUICK_COLLAB_VOTE_LIMITS.MIN_OPTIONS
    || input.options.length > QUICK_COLLAB_VOTE_LIMITS.MAX_OPTIONS
  ) {
    return {
      ok: false,
      message: `options must contain ${QUICK_COLLAB_VOTE_LIMITS.MIN_OPTIONS}-${QUICK_COLLAB_VOTE_LIMITS.MAX_OPTIONS} non-empty items`,
    };
  }
  const options: string[] = [];
  for (let i = 0; i < input.options.length; i += 1) {
    const raw = input.options[i];
    if (typeof raw !== 'string') {
      return { ok: false, message: `options[${i}] must be a non-empty string` };
    }
    const trimmed = raw.trim();
    const len = codePointLength(trimmed);
    if (len === 0) {
      return { ok: false, message: `options[${i}] must be non-empty` };
    }
    if (len > QUICK_COLLAB_VOTE_LIMITS.MAX_OPTION_CHARS) {
      return {
        ok: false,
        message: `options[${i}] must be at most ${QUICK_COLLAB_VOTE_LIMITS.MAX_OPTION_CHARS} characters`,
      };
    }
    options.push(trimmed);
  }
  const hasCouncilFields =
    input.reviewKind !== undefined
    || input.decisionSummary !== undefined
    || input.objectiveAnchor !== undefined
    || input.timeoutSec !== undefined;
  return {
    ok: true,
    question,
    options,
    visibility: visibilityRes.visibility,
    ...(hasCouncilFields ? { reviewKind } : {}),
    ...(decisionSummary !== null ? { decisionSummary } : {}),
    ...(objectiveAnchor !== null ? { objectiveAnchor } : {}),
    ...(timeoutSec !== null ? { timeoutSec } : {}),
  };
}

export function validateQuickCollabVoteReason(
  raw: unknown,
  opts?: { required?: boolean },
):
  | { ok: true; reason: string | undefined }
  | { ok: false; message: string } {
  const required = opts?.required === true;
  if (raw === undefined || raw === null) {
    if (required) {
      return {
        ok: false,
        message: 'A substantive independent reason is required for AI votes (at least 4 characters explaining evidence and key risk/trade-off; no bare "ok"/agree).',
      };
    }
    return { ok: true, reason: undefined };
  }
  if (typeof raw !== 'string') {
    return { ok: false, message: 'reason must be a string' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    if (required) {
      return {
        ok: false,
        message: 'A substantive independent reason is required for AI votes (at least 4 characters explaining evidence and key risk/trade-off; no bare "ok"/agree).',
      };
    }
    return { ok: true, reason: undefined };
  }
  const len = codePointLength(trimmed);
  if (len > QUICK_COLLAB_VOTE_LIMITS.MAX_REASON_CHARS) {
    return {
      ok: false,
      message: `reason must be at most ${QUICK_COLLAB_VOTE_LIMITS.MAX_REASON_CHARS} characters`,
    };
  }
  if (required) {
    const strippedInvisible = trimmed.replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim();
    const rawToken = strippedInvisible.toLowerCase();
    const normalizedToken = strippedInvisible.replace(REASON_EDGE_NON_CONTENT_RE, '').replace(/\s+/g, ' ').toLowerCase();
    if (
      RUBBER_STAMP_REASONS.has(rawToken)
      || RUBBER_STAMP_REASONS.has(normalizedToken)
      || codePointLength(normalizedToken) < 4
    ) {
      return {
        ok: false,
        message: 'Reason is too brief or rubber-stamp. Provide an independent rationale (>=4 chars) citing concrete evidence, risk, or trade-off.',
      };
    }
  }
  return { ok: true, reason: trimmed };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isValidQuickCollabVoteVoter(value: unknown): value is QuickCollabVoteVoter {
  if (!isPlainRecord(value)) return false;
  return typeof value.voterKey === 'string' && typeof value.alias === 'string';
}

export function isValidQuickCollabVoteBallot(value: unknown): value is QuickCollabVoteBallot {
  if (!isPlainRecord(value)) return false;
  return typeof value.voterKey === 'string'
    && typeof value.alias === 'string'
    && typeof value.optionIndex === 'number'
    && Number.isInteger(value.optionIndex)
    && value.optionIndex >= 0
    && typeof value.isHuman === 'boolean'
    && (value.reason === undefined || typeof value.reason === 'string')
    && isFiniteNumber(value.votedAt);
}

function normalizeQuickCollabVoteBallot(value: unknown): QuickCollabVoteBallot | null {
  if (!isPlainRecord(value)) return null;
  if (
    typeof value.voterKey !== 'string'
    || typeof value.alias !== 'string'
    || typeof value.optionIndex !== 'number'
    || !Number.isInteger(value.optionIndex)
    || value.optionIndex < 0
    || typeof value.isHuman !== 'boolean'
  ) {
    return null;
  }
  const votedAt = isFiniteNumber(value.votedAt) ? value.votedAt : 0;
  if (typeof value.reason === 'string') {
    return {
      voterKey: value.voterKey,
      alias: value.alias,
      optionIndex: value.optionIndex,
      reason: value.reason,
      isHuman: value.isHuman,
      votedAt,
    };
  }
  return {
    voterKey: value.voterKey,
    alias: value.alias,
    optionIndex: value.optionIndex,
    isHuman: value.isHuman,
    votedAt,
  };
}

export function hasValidQuickCollabVoteTally(tally: unknown): tally is QuickCollabVoteTally {
  if (!isPlainRecord(tally)) return false;
  if (
    !isFiniteNumber(tally.totalVotes)
    || !isFiniteNumber(tally.eligibleCount)
    || !isFiniteNumber(tally.eligibleVotedCount)
    || !(tally.winnerIndex === null || (typeof tally.winnerIndex === 'number' && Number.isInteger(tally.winnerIndex)))
    || typeof tally.isTie !== 'boolean'
    || typeof tally.allEligibleVoted !== 'boolean'
    || !Array.isArray(tally.options)
  ) {
    return false;
  }
  return tally.options.every((opt) => (
    isPlainRecord(opt)
    && isFiniteNumber(opt.index)
    && isFiniteNumber(opt.count)
    && isFiniteNumber(opt.percent)
    && typeof opt.label === 'string'
    && Array.isArray(opt.ballots)
    && opt.ballots.every(isValidQuickCollabVoteBallot)
  ));
}

export function normalizeQuickCollabVoteRecord(raw: QuickCollabVoteRecord): QuickCollabVoteRecord {
  const options = Array.isArray(raw.options)
    ? raw.options.filter((o): o is string => typeof o === 'string')
    : [];
  const ballots = Array.isArray(raw.ballots)
    ? raw.ballots
      .map(normalizeQuickCollabVoteBallot)
      .filter((b): b is QuickCollabVoteBallot => b !== null)
    : [];
  const eligibleVoters = Array.isArray(raw.eligibleVoters)
    ? raw.eligibleVoters.filter(isValidQuickCollabVoteVoter)
    : [];
  const status = raw.status === QUICK_COLLAB_VOTE_STATUS.CLOSED
    ? QUICK_COLLAB_VOTE_STATUS.CLOSED
    : QUICK_COLLAB_VOTE_STATUS.OPEN;
  const visibility = normalizeQuickCollabVoteVisibility(raw.visibility);
  const tally = hasValidQuickCollabVoteTally(raw.tally) && raw.tally.options.length === options.length
    ? raw.tally
    : computeQuickCollabVoteTally(options, ballots, eligibleVoters, status);
  return { ...raw, options, ballots, eligibleVoters, status, visibility, tally };
}

function validVersion(vote: QuickCollabVoteRecord): number | null {
  return typeof vote.version === 'number' && Number.isFinite(vote.version) && vote.version > 0
    ? Math.floor(vote.version)
    : null;
}

function maxBallotTimestamp(vote: QuickCollabVoteRecord): number {
  if (!Array.isArray(vote.ballots)) return 0;
  let max = 0;
  for (const b of vote.ballots) {
    if (isPlainRecord(b) && isFiniteNumber(b.votedAt) && b.votedAt > max) {
      max = b.votedAt;
    }
  }
  return max;
}

/**
 * Monotonic snapshot guard shared across daemon, web store, and vote card.
 * Rejects stale/out-of-order vote snapshots so a delayed create or cast response
 * can never revert a newer ballot or reopen a closed vote.
 */
export function shouldAcceptQuickCollabVoteSnapshot(
  current: QuickCollabVoteRecord | null | undefined,
  incoming: QuickCollabVoteRecord | null | undefined,
): boolean {
  if (!incoming || typeof incoming.id !== 'string' || !incoming.id.trim()) return false;
  if (!current) return true;
  if (incoming.id !== current.id) return false;

  const curVer = validVersion(current);
  const nextVer = validVersion(incoming);
  const curClosed = current.status === QUICK_COLLAB_VOTE_STATUS.CLOSED;
  const nextClosed = incoming.status === QUICK_COLLAB_VOTE_STATUS.CLOSED;

  if (curVer !== null && nextVer !== null) {
    if (nextVer !== curVer) return nextVer > curVer;
    return !curClosed && nextClosed;
  }
  if (curVer !== null && nextVer === null) {
    return !curClosed && nextClosed;
  }
  if (curVer === null && nextVer !== null) {
    return !(curClosed && !nextClosed);
  }
  // Both legacy unversioned snapshots.
  if (curClosed !== nextClosed) return nextClosed;
  const curLen = Array.isArray(current.ballots) ? current.ballots.length : 0;
  const nextLen = Array.isArray(incoming.ballots) ? incoming.ballots.length : 0;
  if (curLen !== nextLen) return nextLen > curLen;
  return maxBallotTimestamp(incoming) > maxBallotTimestamp(current);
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
  const abstentionCount = status === QUICK_COLLAB_VOTE_STATUS.CLOSED
    ? Math.max(0, eligibleCount - eligibleVotedCount)
    : undefined;

  return {
    totalVotes,
    eligibleCount,
    eligibleVotedCount,
    ...(abstentionCount !== undefined ? { abstentionCount } : {}),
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
  visibility?: QuickCollabVoteVisibility;
  reviewKind?: AdvisoryCouncilReviewKind;
  decisionSummary?: string | null;
  objectiveAnchor?: string | null;
  timeoutAt?: number | null;
}): string {
  const isPublic = normalizeQuickCollabVoteVisibility(input.visibility) === QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC;
  const isCouncil = input.reviewKind === ADVISORY_COUNCIL_REVIEW_KIND.COUNCIL;
  const rulesHeader = isPublic
    ? '[Voting Rules — Public, Independent & Convergence-Focused]'
    : '[Voting Rules — Blind, Independent & Convergence-Focused]';
  const visibilityRule = isPublic
    ? '1. Public ballot: Ballots and reasons are visible live while open. Still judge independently from first-hand evidence and give a substantive reason.'
    : '1. Blind ballot: Other voters\' choices are hidden until close. Do NOT reveal or hint your chosen option in your reply text (a brief ack like "Ballot cast" suffices).';
  const councilHeaderLines: string[] = [];
  if (isCouncil) {
    councilHeaderLines.push('ReviewKind: council');
    if (input.decisionSummary?.trim()) {
      councilHeaderLines.push(`DecisionSummary: ${input.decisionSummary.trim()}`);
    }
    if (input.objectiveAnchor?.trim()) {
      councilHeaderLines.push(`ObjectiveAnchor:\n${input.objectiveAnchor.trim()}`);
    }
    if (typeof input.timeoutAt === 'number' && Number.isFinite(input.timeoutAt)) {
      councilHeaderLines.push(`DeadlineEpochMs: ${Math.floor(input.timeoutAt)}`);
    }
  }
  const lines = [
    `${QUICK_COLLAB_VOTE_PROMPT_PREFIX} voteId: ${input.voteId}`,
    `Question: ${input.question}`,
    ...councilHeaderLines,
    'Options:',
    ...input.options.map((opt, idx) => `${idx}: ${opt}`),
    '',
    rulesHeader,
    visibilityRule,
    '2. Independent evidence: Decide from first-hand code, files, and facts—do not defer to host framing or prior chat. Check at least 1 substantive risk or alternative trade-off before voting.',
    '3. Materiality & anti-nitpick (aligned with audit_convergence_v1): Oppose or choose an alternative ONLY for substantive issues (P0/P1 defects, unmet acceptance criteria, missing key evidence, or high-impact architectural/trade-off divergence). Do NOT oppose merely for contrarianism, style/wording/P3-P4 nitpicks, out-of-scope hypotheses, or settled product trade-offs; note minor improvements as non-blocking follow-ups inside reason without stalling convergence.',
    '4. Substantive reason required: Cite key evidence and the main risk/trade-off in reason (bare "ok", "agree", "+1", "同意", "同上" are rejected).',
    '',
    `Please vote with ${QUICK_COLLAB_VOTE_MCP_TOOL}(action="cast", voteId=${JSON.stringify(input.voteId)}, optionIndex=<0-${input.options.length - 1}>, reason="<required substantive rationale: key evidence + main risk/trade-off>").`,
  ];
  return lines.join('\n');
}

export function formatQuickCollabVoteSummary(
  vote: QuickCollabVoteRecord,
  options?: { closedByOwner?: boolean; closedByTimeout?: boolean },
): string {
  const normalized = normalizeQuickCollabVoteRecord(vote);
  const { tally } = normalized;
  const header = options?.closedByOwner
    ? `[Quick-Collab Vote Closed by Owner] ${normalized.question}`
    : options?.closedByTimeout
      ? `[Quick-Collab Vote Timed Out] ${normalized.question}`
      : `[Quick-Collab Vote Completed] ${normalized.question}`;
  const outcome = tally.totalVotes === 0
    ? 'Outcome: No votes cast.'
    : tally.isTie
      ? 'Outcome: Tie.'
      : tally.winnerIndex !== null && normalized.options[tally.winnerIndex] !== undefined
        ? `Outcome: Winner is [${tally.winnerIndex}] ${normalized.options[tally.winnerIndex]}.`
        : 'Outcome: Closed.';

  const abstentions = Math.max(0, tally.eligibleCount - tally.eligibleVotedCount);
  const lines: string[] = [
    header,
    `voteId: ${normalized.id}`,
    outcome,
    ...(normalized.councilOutcome ? [`CouncilOutcome: ${normalized.councilOutcome}`] : []),
    `Total votes: ${tally.totalVotes} (eligible voted: ${tally.eligibleVotedCount}/${tally.eligibleCount}${abstentions > 0 ? `, abstentions: ${abstentions}` : ''})`,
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
  lines.push('Please summarize the final vote result, key divergences, and evidence for the user; record minor non-blocking suggestions as follow-ups without looping into re-votes.');
  return lines.join('\n');
}
