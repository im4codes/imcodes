/**
 * Quick-Collab `@Agent` group-style collaboration protocol shared across
 * daemon, server, and web.
 *
 * Canonical routing identity is ALWAYS immutable:
 *   - server: `servers.id` (`serverId`)
 *   - main session: `sessions.name` (`deck_*`) + `sessions.id`
 *   - sub-session: `deck_sub_<id>` (`sub_sessions.id`)
 *
 * Mutable display labels (`servers.name`, `sessions.label`, `sub_sessions.label`,
 * and user-provided `custom_alias`) NEVER affect routing. When `custom_alias` is
 * null, the server dynamically computes `defaultName` from live DB rows:
 *   - main session: `<server>:<session>`
 *   - sub-session:  `<server>:<session>:<subLabel>`
 */

import { neutralizeUnbalancedParens } from './machine-reference.js';
import { SERVER_MARKER_PREFIX } from './server-reference.js';
import {
  formatReadableSessionDisplayName,
  isRawSessionNameToken,
} from './sanitize-project-name.js';

import { QUICK_COLLAB_VOTE_MCP_TOOL } from './quick-collab-votes.js';
import {
  QUICK_COLLAB_HOST_CONTEXT_CLOSE_TAG,
  QUICK_COLLAB_HOST_CONTEXT_OPEN_TAG_NAME,
  buildQuickCollabHostContextBlock,
  type QuickCollabHostContextItem,
} from './quick-collab-host-context.js';
export * from './quick-collab-host-context.js';

export const QUICK_COLLAB_API_PATH = '/api/quick-collab' as const;
export const QUICK_COLLAB_MARKER_PREFIX = '@(' as const;
export const QUICK_COLLAB_SEND_FIELD = 'resolvedQuickCollabAgents' as const;
export const QUICK_COLLAB_NOTIFY_CHANNEL = 'imcodes_quick_collab' as const;
export const QUICK_COLLAB_GROUP_CONTRACT_ID = 'quick_collab_group_v1' as const;
export const QUICK_COLLAB_INBOUND_OPEN_TAG = '<imcodes-quick-collab-inbound>' as const;
export const QUICK_COLLAB_INBOUND_CLOSE_TAG = '</imcodes-quick-collab-inbound>' as const;
export const QUICK_COLLAB_ROSTER_OPEN_TAG = '<imcodes-group-roster>' as const;
export const QUICK_COLLAB_ROSTER_CLOSE_TAG = '</imcodes-group-roster>' as const;
export const QUICK_COLLAB_RECENT_CONTEXT_CLOSE_TAG = '</imcodes-group-recent-context>' as const;
export const QUICK_COLLAB_ALL_TOKEN = '@all' as const;
export const QUICK_COLLAB_ALL_SERVER_ID = 'all' as const;
export const QUICK_COLLAB_ALL_SESSION_KEY = 'all' as const;
export const QUICK_COLLAB_ALL_ALIASES = Object.freeze([
  'all',
  '所有人',
  '全员',
  '全体',
  'todos',
  'все',
  '全員',
  '전체',
] as const);
export const QUICK_COLLAB_COUNCIL_TOKEN = '@council' as const;
export const QUICK_COLLAB_COUNCIL_SERVER_ID = 'council' as const;
export const QUICK_COLLAB_COUNCIL_SESSION_KEY = 'council' as const;
export const QUICK_COLLAB_COUNCIL_ALIASES = Object.freeze([
  'council',
  '参谋团',
  '參謀團',
  'consejo',
  'совет',
  '参謀団',
  '자문단',
] as const);

export const QUICK_COLLAB_THREAD_STATUS = Object.freeze({
  ACTIVE: 'active',
  CLOSED: 'closed',
} as const);
export type QuickCollabThreadStatus =
  (typeof QUICK_COLLAB_THREAD_STATUS)[keyof typeof QUICK_COLLAB_THREAD_STATUS];

export const QUICK_COLLAB_TARGET_KINDS = Object.freeze({
  MAIN: 'main',
  SUB: 'sub',
} as const);
export type QuickCollabTargetKind =
  (typeof QUICK_COLLAB_TARGET_KINDS)[keyof typeof QUICK_COLLAB_TARGET_KINDS];

export const QUICK_COLLAB_MESSAGE_STATUS = Object.freeze({
  PENDING: 'pending',
  DELIVERED: 'delivered',
  MIRRORED: 'mirrored',
  EXPIRED: 'expired',
} as const);
export type QuickCollabMessageStatus =
  (typeof QUICK_COLLAB_MESSAGE_STATUS)[keyof typeof QUICK_COLLAB_MESSAGE_STATUS];

export const QUICK_COLLAB_SEND_STATUS = Object.freeze({
  DELIVERED: 'delivered',
  QUEUED: 'queued',
  FAILED: 'failed',
} as const);
export type QuickCollabSendStatus =
  (typeof QUICK_COLLAB_SEND_STATUS)[keyof typeof QUICK_COLLAB_SEND_STATUS];

export const QUICK_COLLAB_MCP_TOOLS = Object.freeze({
  LIST: 'quick_collab_list',
  ADD: 'quick_collab_add',
  REMOVE: 'quick_collab_remove',
  SEND: 'quick_collab_send',
  VOTE: QUICK_COLLAB_VOTE_MCP_TOOL,
} as const);

export type QuickCollabMcpToolName =
  (typeof QUICK_COLLAB_MCP_TOOLS)[keyof typeof QUICK_COLLAB_MCP_TOOLS];

export const QUICK_COLLAB_MCP_TOOL_NAME_LIST = Object.freeze([
  QUICK_COLLAB_MCP_TOOLS.LIST,
  QUICK_COLLAB_MCP_TOOLS.ADD,
  QUICK_COLLAB_MCP_TOOLS.REMOVE,
  QUICK_COLLAB_MCP_TOOLS.SEND,
  QUICK_COLLAB_MCP_TOOLS.VOTE,
] as const);

export const QUICK_COLLAB_WS_MSG = Object.freeze({
  DELIVER: 'quick_collab.deliver',
  OUTBOUND: 'quick_collab.outbound',
  MIRROR_REPLY: 'quick_collab.mirror_reply',
  AGENTS_UPDATED: 'quick_collab.agents_updated',
  THREAD_CLOSED: 'quick_collab.thread_closed',
} as const);

export const QUICK_COLLAB_TIMELINE_EVENTS = Object.freeze({
  OUTBOUND: 'quick_collab.outbound',
  REPLY: 'quick_collab.reply',
} as const);

export const QUICK_COLLAB_NOTIFY_KINDS = Object.freeze({
  DELIVER: 'deliver',
  OUTBOUND: 'outbound',
  MIRROR_REPLY: 'mirror_reply',
  AGENTS_UPDATED: 'agents_updated',
  THREAD_CLOSED: 'thread_closed',
  VOTE_UPDATED: 'vote_updated',
  ADD_APPROVAL_UPDATED: 'add_approval_updated',
} as const);
export type QuickCollabNotifyKind =
  (typeof QUICK_COLLAB_NOTIFY_KINDS)[keyof typeof QUICK_COLLAB_NOTIFY_KINDS];

export const QUICK_COLLAB_ERRORS = Object.freeze({
  INVALID_REQUEST: 'quick_collab_invalid_request',
  TARGET_NOT_FOUND: 'quick_collab_target_not_found',
  FORBIDDEN: 'quick_collab_forbidden',
  EXTERNAL_SESSION_NOT_ALLOWED: 'quick_collab_external_session_not_allowed',
  LIMIT_EXCEEDED: 'quick_collab_limit_exceeded',
  DUPLICATE: 'quick_collab_duplicate',
  BODY_TOO_LARGE: 'quick_collab_body_too_large',
  MIRROR_FORBIDDEN: 'quick_collab_mirror_forbidden',
  MIRROR_NOT_FOUND: 'quick_collab_mirror_not_found',
  MIRROR_EXPIRED: 'quick_collab_mirror_expired',
  MIRROR_ALREADY_USED: 'quick_collab_mirror_already_used',
  HOP_LIMIT_EXCEEDED: 'quick_collab_hop_limit_exceeded',
  THREAD_CLOSED: 'quick_collab_thread_closed',
  THREAD_NOT_FOUND: 'quick_collab_thread_not_found',
} as const);
export type QuickCollabErrorCode =
  (typeof QUICK_COLLAB_ERRORS)[keyof typeof QUICK_COLLAB_ERRORS];

export const QUICK_COLLAB_LIMITS = Object.freeze({
  MAX_AGENTS_PER_WINDOW: 50,
  MAX_TARGETS_PER_SEND: 50,
  DISPATCH_CONCURRENCY: 8,
  FAN_IN_TIMEOUT_MS: 90_000,
  CLAIM_LEASE_MS: 30_000,
  RECENT_CONTEXT_LIMIT: 5,
  RECENT_CONTEXT_MAX_BYTES: 3 * 1024,
  MAX_ALIAS_CHARS: 64,
  MAX_BODY_BYTES: 32 * 1024,
  MAX_REPLY_CHARS: 8_000,
  MAX_HOP_COUNT: 1,
  MIRROR_TTL_MS: 30 * 60 * 1000,
  OFFLINE_TTL_MS: 7 * 24 * 60 * 60 * 1000,
  MAX_PENDING_MIRRORS: 500,
  MAX_RESOLVED_HINTS: 50,
  MAX_SERVER_ID_CHARS: 128,
  MAX_SESSION_KEY_CHARS: 128,
} as const);

const SUB_SESSION_PREFIX = 'deck_sub_';
// Strip C0/C1 control chars and Unicode bidi override/isolate chars.
const CONTROL_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu;
const CONTROL_BIDI_SINGLE_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const QUICK_COLLAB_ID_SEGMENT_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const QUICK_COLLAB_REF_ID_SCAN_MAX = 512;
const QUICK_COLLAB_REF_NOTE_SCAN_MAX = 256;

export interface ExtractedQuickCollabReference {
  serverId: string;
  sessionKey: string;
  alias?: string;
  raw: string;
  start: number;
  end: number;
}

export interface QuickCollabReferenceTextSegment {
  type: 'text' | 'quick_collab_ref';
  value: string;
  start: number;
  end: number;
  serverId?: string;
  sessionKey?: string;
  alias?: string;
}

export type QuickCollabReferenceScanResult =
  | {
      matched: true;
      end: number;
      serverId: string;
      sessionKey: string;
      alias?: string;
      nextScanFrom: number;
    }
  | { matched: false; nextScanFrom: number };

export interface QuickCollabAgentDto {
  id: string;
  hostServerId: string;
  hostSessionKey: string;
  targetServerId: string;
  targetSessionKey: string;
  targetSessionId: string | null;
  targetKind: QuickCollabTargetKind;
  customAlias: string | null;
  defaultName: string;
  effectiveAlias: string;
  serverName: string;
  online: boolean;
  sessionLabel: string | null;
  projectName: string | null;
  subLabel: string | null;
  parentSession: string | null;
  state: string | null;
  agentType: string | null;
  missing: boolean;
  isSubordinateOrgUnit?: boolean;
  orgUnitName?: string | null;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface QuickCollabCandidateSession {
  serverId: string;
  serverName: string;
  online: boolean;
  sessionKey: string;
  sessionId: string | null;
  kind: QuickCollabTargetKind;
  sessionLabel: string | null;
  projectName: string | null;
  subLabel: string | null;
  parentSession: string | null;
  state: string | null;
  agentType: string | null;
  defaultName: string;
  alreadyAdded: boolean;
}

export interface QuickCollabCandidateServerGroup {
  serverId: string;
  serverName: string;
  online: boolean;
  sessions: QuickCollabCandidateSession[];
}

export interface QuickCollabCandidatesResponse {
  currentSubs: QuickCollabCandidateSession[];
  sameServer: QuickCollabCandidateSession[];
  remoteServers: QuickCollabCandidateServerGroup[];
}

export interface QuickCollabMirrorContext {
  correlationId: string;
  messageId: string;
  originServerId: string;
  originSessionKey: string;
  targetServerId: string;
  targetSessionKey: string;
  targetAlias: string;
  hopCount: 1;
  expiresAt: number;
}

export interface QuickCollabRosterMember {
  serverId: string;
  serverName?: string;
  sessionKey: string;
  kind: QuickCollabTargetKind;
  alias: string;
  online?: boolean;
  isHost?: boolean;
}

export interface QuickCollabRecentContextItem {
  senderAlias: string;
  text: string;
  ts?: number;
  kind?: 'outbound' | 'reply';
}

export interface QuickCollabWakeupCoverage {
  /** Exact mirrored reply messageIds covered by this host wakeup. */
  messageIds?: string[];
  /** Exact outbound correlationIds whose original prompt is included in this host wakeup. */
  correlationIds?: string[];
}

export interface QuickCollabOriginAttachment {
  seq: number;
  path: string;
  name?: string;
  attachmentId?: string;
}

export interface QuickCollabDeliverPayload {
  messageId: string;
  correlationId: string;
  threadId?: string;
  batchId?: string;
  wakeHostOnReply?: boolean;
  isAll?: boolean;
  isCouncil?: boolean;
  isWakeup?: boolean;
  turnSeq?: number;
  originServerId: string;
  originServerName: string;
  originSessionKey: string;
  originAlias: string;
  hostServerId?: string;
  hostSessionKey?: string;
  hostLabel?: string;
  targetServerId: string;
  targetSessionKey: string;
  targetKind: QuickCollabTargetKind;
  targetAlias: string;
  body: string;
  originAttachments?: QuickCollabOriginAttachment[];
  roster?: QuickCollabRosterMember[];
  hostContext?: QuickCollabHostContextItem[];
  recentContext?: QuickCollabRecentContextItem[];
  hopCount: 1;
  expiresAt: number;
  createdAt: number;
  /** Exact mirrored reply messageIds covered by this host wakeup (any arrival order). */
  coveredReplyMessageIds?: string[];
  /** Exact outbound correlationIds whose original prompt is included in this host wakeup. */
  coveredOutboundCorrelationIds?: string[];
}

export interface QuickCollabDeliverFrame {
  type: typeof QUICK_COLLAB_WS_MSG.DELIVER;
  message: QuickCollabDeliverPayload;
}

export interface QuickCollabOutboundPayload {
  correlationId: string;
  threadId?: string;
  batchId?: string;
  isAll?: boolean;
  isCouncil?: boolean;
  wakeHostOnReply?: boolean;
  originServerId: string;
  originSessionKey: string;
  displayText: string;
  body: string;
  originAttachments?: QuickCollabOriginAttachment[];
  targets: Array<{
    messageId: string;
    serverId: string;
    sessionKey: string;
    kind: QuickCollabTargetKind;
    alias: string;
    status: QuickCollabSendStatus;
  }>;
  createdAt: number;
}

export interface QuickCollabOutboundFrame {
  type: typeof QUICK_COLLAB_WS_MSG.OUTBOUND;
  payload: QuickCollabOutboundPayload;
}

export interface QuickCollabMirrorReplyPayload {
  messageId: string;
  correlationId: string;
  threadId?: string;
  batchId?: string;
  turnSeq?: number;
  originServerId: string;
  originSessionKey: string;
  fromServerId: string;
  fromServerName: string;
  fromSessionKey: string;
  fromKind: QuickCollabTargetKind;
  fromAlias: string;
  replyText: string;
  wokeTargets?: string[];
  threadClosed?: boolean;
  hopCount: 1;
  createdAt: number;
}

export interface QuickCollabMirrorReplyFrame {
  type: typeof QUICK_COLLAB_WS_MSG.MIRROR_REPLY;
  payload: QuickCollabMirrorReplyPayload;
}

export interface QuickCollabAgentsUpdatedFrame {
  type: typeof QUICK_COLLAB_WS_MSG.AGENTS_UPDATED;
  hostServerId: string;
  hostSessionKey: string;
  count: number;
}

export interface QuickCollabThreadClosedFrame {
  type: typeof QUICK_COLLAB_WS_MSG.THREAD_CLOSED;
  threadId: string;
  hostServerId: string;
  hostSessionKey: string;
  closedBy?: string | null;
  closedReason?: string | null;
  closedAt: number;
}

export interface QuickCollabNotifyPayload {
  kind: QuickCollabNotifyKind;
  messageId: string;
  serverId: string;
  correlationId?: string;
  threadId?: string;
  hostSessionKey?: string;
  count?: number;
  closedBy?: string | null;
  closedReason?: string | null;
  voteId?: string;
}

export interface QuickCollabSendTargetInput {
  serverId: string;
  sessionKey: string;
  alias?: string;
}

export interface QuickCollabSendRequest {
  hostServerId: string;
  hostSessionKey: string;
  body: string;
  /** Optional per-target-server message body overrides (e.g. rewritten local attachment paths). */
  bodyByServer?: Record<string, string>;
  /** Lightweight host attachment metadata so remote daemons pull directly via P2P or R2 (no server byte relay). */
  originAttachments?: QuickCollabOriginAttachment[];
  displayText?: string;
  targets?: QuickCollabSendTargetInput[];
  all?: boolean;
  council?: boolean;
  wakeHostOnReply?: boolean;
  threadId?: string;
}

export interface QuickCollabSendTargetResult {
  serverId: string;
  sessionKey: string;
  kind: QuickCollabTargetKind;
  alias: string;
  messageId: string;
  status: QuickCollabSendStatus;
  error?: QuickCollabErrorCode;
}

export interface QuickCollabSendResponse {
  correlationId: string;
  threadId?: string;
  batchId?: string;
  isAll?: boolean;
  isCouncil?: boolean;
  wakeHostOnReply?: boolean;
  results: QuickCollabSendTargetResult[];
}

export interface ResolvedQuickCollabAgentHint {
  alias: string;
  serverId: string;
  sessionKey: string;
  kind: QuickCollabTargetKind;
  defaultName?: string;
  online?: boolean;
}

export type SendQuickCollabAgentResolution = ResolvedQuickCollabAgentHint[];

export interface QuickCollabMentionMember {
  serverId: string;
  sessionKey: string;
  kind: QuickCollabTargetKind;
  effectiveAlias: string;
  defaultName?: string;
  missing?: boolean;
}

export interface ParsedLeadingQuickCollabMentions<T extends QuickCollabMentionMember = QuickCollabMentionMember> {
  targets: T[];
  body: string;
  displayText: string;
  isAll?: boolean;
  isCouncil?: boolean;
}

/** True when a token (without leading `@`) refers to the quick-collab `@all` broadcast handle. */
export function isQuickCollabAllToken(token: string | null | undefined): boolean {
  if (typeof token !== 'string') return false;
  const lowered = token.trim().toLowerCase();
  if (!lowered) return false;
  return (QUICK_COLLAB_ALL_ALIASES as readonly string[]).some((a) => a.toLowerCase() === lowered);
}

/** True when a canonical marker points at the synthetic `@all` group broadcast capsule. */
export function isQuickCollabAllMarker(serverId: string, sessionKey: string): boolean {
  return serverId === QUICK_COLLAB_ALL_SERVER_ID && sessionKey === QUICK_COLLAB_ALL_SESSION_KEY;
}

/** Build the clickable composer capsule marker for `@all` broadcast. */
export function buildQuickCollabAllComposerReference(label = 'all'): string {
  return buildQuickCollabComposerReference(
    QUICK_COLLAB_ALL_SERVER_ID,
    QUICK_COLLAB_ALL_SESSION_KEY,
    sanitizeQuickCollabAlias(label) ?? 'all',
  );
}

/** True when a token (without leading `@`) refers to the Advisory Council `@council` broadcast handle. */
export function isQuickCollabCouncilToken(token: string | null | undefined): boolean {
  if (typeof token !== 'string') return false;
  const lowered = token.trim().toLowerCase();
  if (!lowered) return false;
  return (QUICK_COLLAB_COUNCIL_ALIASES as readonly string[]).some((a) => a.toLowerCase() === lowered);
}

/** True when a canonical marker points at the synthetic `@council` broadcast capsule. */
export function isQuickCollabCouncilMarker(serverId: string, sessionKey: string): boolean {
  return serverId === QUICK_COLLAB_COUNCIL_SERVER_ID && sessionKey === QUICK_COLLAB_COUNCIL_SESSION_KEY;
}

/** Build the clickable composer capsule marker for `@council` Advisory Council broadcast. */
export function buildQuickCollabCouncilComposerReference(label = 'council'): string {
  return buildQuickCollabComposerReference(
    QUICK_COLLAB_COUNCIL_SERVER_ID,
    QUICK_COLLAB_COUNCIL_SESSION_KEY,
    sanitizeQuickCollabAlias(label) ?? 'council',
  );
}

function cleanLabelSegment(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFC')
    .replace(CONTROL_BIDI_RE, ' ')
    .replace(/[:@]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Determine whether a canonical session key refers to a sub-session (`deck_sub_*`). */
export function isQuickCollabSubSessionKey(sessionKey: string): boolean {
  return typeof sessionKey === 'string' && sessionKey.startsWith(SUB_SESSION_PREFIX);
}

/** Extract the `sub_sessions.id` from a `deck_sub_<id>` session key, or `null`. */
export function extractQuickCollabSubSessionId(sessionKey: string): string | null {
  if (!isQuickCollabSubSessionKey(sessionKey)) return null;
  const id = sessionKey.slice(SUB_SESSION_PREFIX.length).trim();
  return id.length > 0 ? id : null;
}

/**
 * Sanitize a mutable alias into a single-token `@alias` handle:
 * NFC-normalizes, strips control/bidi chars, trims leading `@`, collapses
 * internal whitespace into `-`, and clamps to `QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS`.
 * Returns `null` when empty.
 */
export function sanitizeQuickCollabAlias(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw
    .normalize('NFC')
    .replace(CONTROL_BIDI_RE, ' ')
    .trim()
    .replace(/^@+/, '')
    .replace(/@+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) return null;
  const cps = [...cleaned];
  if (cps.length > QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS) {
    cleaned = cps.slice(0, QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS).join('').replace(/-+$/g, '');
  }
  return cleaned || null;
}

/**
 * Dynamically build the default display name for a quick-collab target:
 *   - main session: `<server>:<session>`
 *   - sub-session:  `<server>:<session>:<subLabel>`
 */
export function buildQuickCollabDefaultName(input: {
  serverName?: string | null;
  serverId?: string | null;
  sessionLabel?: string | null;
  projectName?: string | null;
  sessionKey?: string | null;
  subLabel?: string | null;
  targetKind: QuickCollabTargetKind;
}): string {
  const serverPart = cleanLabelSegment(input.serverName) || cleanLabelSegment(input.serverId) || 'server';
  const sessionPart = cleanLabelSegment(input.sessionLabel)
    || cleanLabelSegment(input.projectName)
    || cleanLabelSegment(input.sessionKey)
    || 'session';
  if (input.targetKind === QUICK_COLLAB_TARGET_KINDS.SUB) {
    const subPart = cleanLabelSegment(input.subLabel)
      || cleanLabelSegment(input.sessionKey ? extractQuickCollabSubSessionId(input.sessionKey) : null)
      || 'sub';
    const joined = `${serverPart}:${sessionPart}:${subPart}`;
    return [...joined].slice(0, QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS).join('');
  }
  const joined = `${serverPart}:${sessionPart}`;
  return [...joined].slice(0, QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS).join('');
}

function isTokenBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return /\s|[,.;:!?()[\]{}<>"'`，。；：！？、（）【】《》]/u.test(ch);
}

/**
 * Build a canonical clickable capsule marker `@(<serverId>/<sessionKey>)-(<alias>)`
 * (or bare `@(<serverId>/<sessionKey>)` when no alias is provided).
 * Mirrors `buildServerComposerReference` from `shared/server-reference.ts`.
 */
export function buildQuickCollabComposerReference(
  serverId: string,
  sessionKey: string,
  alias?: string | null,
): string {
  const bare = `${QUICK_COLLAB_MARKER_PREFIX}${serverId}/${sessionKey})`;
  const cleanedAlias = sanitizeQuickCollabAlias(alias);
  if (!cleanedAlias) return bare;
  const safeNote = neutralizeUnbalancedParens(
    cleanedAlias
      .split(QUICK_COLLAB_MARKER_PREFIX).join('＠(')
      .split(SERVER_MARKER_PREFIX).join('：：(')
      .split('^^(').join('＾＾(')
      .split(';;(').join('；；(')
      .split('$$(').join('＄＄(')
      .split('@@').join('＠＠'),
  );
  return `${bare}-(${safeNote})`;
}

/**
 * Scan one `@(<serverId>/<sessionKey>)` or `@(<serverId>/<sessionKey>)-(<alias>)`
 * token starting at `start` in bounded linear time with balanced-parenthesis parsing.
 */
export function scanQuickCollabReferenceAt(
  text: string,
  start: number,
): QuickCollabReferenceScanResult {
  if (!text.startsWith(QUICK_COLLAB_MARKER_PREFIX, start)) {
    return { matched: false, nextScanFrom: Math.min(text.length, start + 1) };
  }
  const idStart = start + QUICK_COLLAB_MARKER_PREFIX.length;
  const scanEnd = Math.min(text.length, idStart + QUICK_COLLAB_REF_ID_SCAN_MAX);
  let closeIdx = -1;
  for (let i = idStart; i < scanEnd; i += 1) {
    const ch = text[i]!;
    if (ch === ')') {
      closeIdx = i;
      break;
    }
    if (ch === '(' || /\s/u.test(ch) || (ch === '@' && text.startsWith(QUICK_COLLAB_MARKER_PREFIX, i))) {
      return { matched: false, nextScanFrom: i === idStart ? idStart : i };
    }
  }
  if (closeIdx === -1) {
    return { matched: false, nextScanFrom: idStart };
  }
  const rawPair = text.slice(idStart, closeIdx);
  const slashIdx = rawPair.indexOf('/');
  if (slashIdx <= 0 || slashIdx !== rawPair.lastIndexOf('/') || slashIdx >= rawPair.length - 1) {
    return { matched: false, nextScanFrom: closeIdx + 1 };
  }
  const serverId = rawPair.slice(0, slashIdx);
  const sessionKey = rawPair.slice(slashIdx + 1);
  if (!QUICK_COLLAB_ID_SEGMENT_RE.test(serverId) || !QUICK_COLLAB_ID_SEGMENT_RE.test(sessionKey)) {
    return { matched: false, nextScanFrom: closeIdx + 1 };
  }
  const idEnd = closeIdx + 1;
  if (!text.startsWith('-(', idEnd)) {
    return { matched: true, end: idEnd, serverId, sessionKey, nextScanFrom: idEnd };
  }

  const noteStart = idEnd + 2;
  const noteEndLimit = Math.min(text.length, noteStart + QUICK_COLLAB_REF_NOTE_SCAN_MAX);
  let depth = 1;
  for (let j = noteStart; j < noteEndLimit; j += 1) {
    const ch = text[j]!;
    if (ch === '\n' || ch === '\r') break;
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        const rawNote = text.slice(noteStart, j).trim();
        if (!rawNote || CONTROL_BIDI_SINGLE_RE.test(rawNote)) {
          return { matched: true, end: idEnd, serverId, sessionKey, nextScanFrom: idEnd };
        }
        return {
          matched: true,
          end: j + 1,
          serverId,
          sessionKey,
          alias: rawNote.normalize('NFC'),
          nextScanFrom: j + 1,
        };
      }
    }
  }
  return { matched: true, end: idEnd, serverId, sessionKey, nextScanFrom: idEnd };
}

/**
 * Split text by canonical `@(<serverId>/<sessionKey>)-(<alias>)` capsule markers
 * in strict O(n) linear time.
 */
export function splitTextByQuickCollabReferences(text: string): QuickCollabReferenceTextSegment[] {
  if (!text) return [];
  if (!text.includes(QUICK_COLLAB_MARKER_PREFIX)) {
    return [{ type: 'text', value: text, start: 0, end: text.length }];
  }
  const segments: QuickCollabReferenceTextSegment[] = [];
  let lastEmit = 0;
  let scanFrom = 0;
  while (scanFrom < text.length) {
    const start = text.indexOf(QUICK_COLLAB_MARKER_PREFIX, scanFrom);
    if (start === -1) break;
    const match = scanQuickCollabReferenceAt(text, start);
    if (!match.matched) {
      scanFrom = match.nextScanFrom;
      continue;
    }
    if (start > lastEmit) {
      segments.push({ type: 'text', value: text.slice(lastEmit, start), start: lastEmit, end: start });
    }
    segments.push({
      type: 'quick_collab_ref',
      value: text.slice(start, match.end),
      start,
      end: match.end,
      serverId: match.serverId,
      sessionKey: match.sessionKey,
      ...(match.alias ? { alias: match.alias } : {}),
    });
    lastEmit = match.end;
    scanFrom = match.end;
  }
  if (lastEmit < text.length) {
    segments.push({ type: 'text', value: text.slice(lastEmit), start: lastEmit, end: text.length });
  }
  return segments;
}

/** Extract distinct valid canonical `@(<serverId>/<sessionKey>)-(<alias>)` markers in order. */
export function extractQuickCollabReferences(text: string): ExtractedQuickCollabReference[] {
  if (!text || !text.includes(QUICK_COLLAB_MARKER_PREFIX)) return [];
  const seen = new Set<string>();
  const out: ExtractedQuickCollabReference[] = [];
  for (const seg of splitTextByQuickCollabReferences(text)) {
    if (seg.type !== 'quick_collab_ref' || !seg.serverId || !seg.sessionKey) continue;
    const key = `${seg.serverId}\0${seg.sessionKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      serverId: seg.serverId,
      sessionKey: seg.sessionKey,
      ...(seg.alias ? { alias: seg.alias } : {}),
      raw: seg.value,
      start: seg.start,
      end: seg.end,
    });
    if (out.length >= QUICK_COLLAB_LIMITS.MAX_RESOLVED_HINTS) break;
  }
  return out;
}

/**
 * Parse leading `@(<serverId>/<sessionKey>)-(<alias>)` canonical markers AND/OR
 * plain typed `@alias1 [@alias2 ...] body` mentions against the current window's
 * pinned quick-collab members. Matches canonical markers by immutable ID first,
 * then plain aliases longest-first (case-insensitive), deduplicating targets.
 *
 * Mid-sentence `@` mentions are NOT matched here — they remain normal
 * `session.send` text and receive synchronous `<imcodes-referenced-agents>` context.
 */
export function parseLeadingQuickCollabMentions<T extends QuickCollabMentionMember>(
  text: string,
  members: readonly T[],
  councilMembers?: readonly T[],
): ParsedLeadingQuickCollabMentions<T> {
  // Strictly ignore double-`@` P2P commands (e.g. `@@all(review)`) so quick-collab `@all`/`@council` never collide.
  if (!text || text.trimStart().startsWith('@@')) {
    return { targets: [], body: text, displayText: text };
  }
  const activeMembers = members.filter((m) => m.missing !== true);
  const activeCouncilMembers = (councilMembers ?? []).filter((m) => m.missing !== true);
  const byId = new Map<string, T>();
  const candidates: Array<{ aliasLower: string; member: T }> = [];
  const registerMember = (member: T): void => {
    const key = `${member.serverId}\0${member.sessionKey}`;
    if (!byId.has(key)) byId.set(key, member);
    const eff = sanitizeQuickCollabAlias(member.effectiveAlias);
    if (eff) candidates.push({ aliasLower: eff.toLowerCase(), member });
    const def = sanitizeQuickCollabAlias(member.defaultName);
    if (def && (!eff || def.toLowerCase() !== eff.toLowerCase())) {
      candidates.push({ aliasLower: def.toLowerCase(), member });
    }
  };
  for (const member of members) registerMember(member);
  for (const advisor of councilMembers ?? []) registerMember(advisor);
  candidates.sort((a, b) => b.aliasLower.length - a.aliasLower.length);
  const allAliasesSorted = [...QUICK_COLLAB_ALL_ALIASES].sort((a, b) => b.length - a.length);
  const councilAliasesSorted = [...QUICK_COLLAB_COUNCIL_ALIASES].sort((a, b) => b.length - a.length);

  let pos = 0;
  let isAll = false;
  let isCouncil = false;
  const targets: T[] = [];
  const seenKeys = new Set<string>();
  const pushMember = (member: T): void => {
    const dedupKey = `${member.serverId}\0${member.sessionKey}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    targets.push(member);
  };
  while (pos < text.length) {
    while (pos < text.length && /\s/u.test(text[pos]!)) pos += 1;
    if (text[pos] !== '@' || text[pos + 1] === '@') break;

    // 1. Canonical clickable capsule marker: @(<serverId>/<sessionKey>)-(<alias>), @(all/all), or @(council/council)
    if (text.startsWith(QUICK_COLLAB_MARKER_PREFIX, pos)) {
      const scan = scanQuickCollabReferenceAt(text, pos);
      if (scan.matched && isTokenBoundaryChar(text[scan.end])) {
        if (isQuickCollabAllMarker(scan.serverId, scan.sessionKey)) {
          isAll = true;
          for (const m of activeMembers) pushMember(m);
        } else if (isQuickCollabCouncilMarker(scan.serverId, scan.sessionKey)) {
          isCouncil = true;
          for (const m of activeCouncilMembers) pushMember(m);
        } else {
          const dedupKey = `${scan.serverId}\0${scan.sessionKey}`;
          const known = byId.get(dedupKey);
          if (known) {
            pushMember(known);
          } else {
            const synthetic = {
              serverId: scan.serverId,
              sessionKey: scan.sessionKey,
              kind: isQuickCollabSubSessionKey(scan.sessionKey)
                ? QUICK_COLLAB_TARGET_KINDS.SUB
                : QUICK_COLLAB_TARGET_KINDS.MAIN,
              effectiveAlias: sanitizeQuickCollabAlias(scan.alias) ?? scan.sessionKey,
            } as T;
            pushMember(synthetic);
          }
        }
        pos = scan.end;
        if (pos < text.length && (text[pos] === ',' || text[pos] === '，' || text[pos] === ':' || text[pos] === '：')) {
          pos += 1;
        }
        continue;
      }
      break;
    }

    // 2a. Leading plain `@council` / localized alias ALWAYS reserves the council
    // broadcast domain (even when empty) so it never falls back to a same-named
    // external member or plain host send. Use an explicit capsule to target a
    // personal member whose alias happens to equal a broadcast keyword.
    const afterAt = pos + 1;
    const lowerSlice = text.slice(afterAt).toLowerCase();
    const matchedCouncilAlias = councilAliasesSorted.find((alias) => {
      if (!lowerSlice.startsWith(alias.toLowerCase())) return false;
      return isTokenBoundaryChar(text[afterAt + alias.length]);
    });
    if (matchedCouncilAlias) {
      isCouncil = true;
      for (const m of activeCouncilMembers) pushMember(m);
      pos = afterAt + matchedCouncilAlias.length;
      if (pos < text.length && (text[pos] === ',' || text[pos] === '，' || text[pos] === ':' || text[pos] === '：')) {
        pos += 1;
      }
      continue;
    }

    // 2b. Leading plain `@all` / localized alias ALWAYS reserves the quick-collab
    // broadcast domain (even when empty) so it never falls back to a same-named
    // advisor or plain host send.
    const matchedAllAlias = allAliasesSorted.find((alias) => {
      if (!lowerSlice.startsWith(alias.toLowerCase())) return false;
      return isTokenBoundaryChar(text[afterAt + alias.length]);
    });
    if (matchedAllAlias) {
      isAll = true;
      for (const m of activeMembers) pushMember(m);
      pos = afterAt + matchedAllAlias.length;
      if (pos < text.length && (text[pos] === ',' || text[pos] === '，' || text[pos] === ':' || text[pos] === '：')) {
        pos += 1;
      }
      continue;
    }

    // 3. Plain typed `@<alias>` matching pinned window members or individual advisors
    let matched: { aliasLower: string; member: T } | null = null;
    for (const cand of candidates) {
      if (!lowerSlice.startsWith(cand.aliasLower)) continue;
      const nextChar = text[afterAt + cand.aliasLower.length];
      if (!isTokenBoundaryChar(nextChar)) continue;
      matched = cand;
      break;
    }
    if (!matched) break;
    pushMember(matched.member);
    pos = afterAt + matched.aliasLower.length;
    if (pos < text.length && (text[pos] === ',' || text[pos] === '，' || text[pos] === ':' || text[pos] === '：')) {
      pos += 1;
    }
  }

  if (targets.length === 0 && !isAll && !isCouncil) {
    return { targets: [], body: text, displayText: text };
  }
  const body = text.slice(pos).trim();
  return {
    targets,
    body,
    displayText: text,
    ...(isAll ? { isAll: true } : {}),
    ...(isCouncil ? { isCouncil: true } : {}),
  };
}

/**
 * Validate and sanitize the optional out-of-band `resolvedQuickCollabAgents`
 * array carried on `session.send`. Hints are never an authorization input.
 */
export function sanitizeResolvedQuickCollabAgents(
  raw: unknown,
): SendQuickCollabAgentResolution | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ResolvedQuickCollabAgentHint[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= QUICK_COLLAB_LIMITS.MAX_RESOLVED_HINTS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (Object.keys(obj).some((k) => FORBIDDEN_KEYS.has(k))) continue;
    const alias = sanitizeQuickCollabAlias(obj.alias);
    const serverId = typeof obj.serverId === 'string' ? obj.serverId.trim() : '';
    const sessionKey = typeof obj.sessionKey === 'string' ? obj.sessionKey.trim() : '';
    const kind = obj.kind === QUICK_COLLAB_TARGET_KINDS.SUB
      ? QUICK_COLLAB_TARGET_KINDS.SUB
      : obj.kind === QUICK_COLLAB_TARGET_KINDS.MAIN
        ? QUICK_COLLAB_TARGET_KINDS.MAIN
        : null;
    if (
      !alias
      || !serverId
      || serverId.length > QUICK_COLLAB_LIMITS.MAX_SERVER_ID_CHARS
      || CONTROL_BIDI_RE.test(serverId)
      || !sessionKey
      || sessionKey.length > QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS
      || CONTROL_BIDI_RE.test(sessionKey)
      || !kind
    ) {
      continue;
    }
    const dedup = `${serverId}\0${sessionKey}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    const defaultName = sanitizeQuickCollabAlias(obj.defaultName) ?? undefined;
    out.push({
      alias,
      serverId,
      sessionKey,
      kind,
      ...(defaultName ? { defaultName } : {}),
      ...(typeof obj.online === 'boolean' ? { online: obj.online } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function textMentionsAlias(text: string, alias: string): boolean {
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`@${escaped}(?=$|[\\s,.;:!?()\\[\\]{}<>"'\`，。；：！？、（）【】《》])`, 'iu');
  return re.test(text);
}

function textMentionsSingleAtAll(text: string): boolean {
  if (!text || !text.includes('@')) return false;
  for (const alias of QUICK_COLLAB_ALL_ALIASES) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<!@)@${escaped}(?=$|[\\s,.;:!?()\\[\\]{}<>"'\`，。；：！？、（）【】《》])`, 'iu');
    if (re.test(text)) return true;
  }
  return extractQuickCollabReferences(text).some((r) => isQuickCollabAllMarker(r.serverId, r.sessionKey));
}

/**
 * Synchronously build the `<imcodes-referenced-agents>` preamble for canonical
 * `@(<serverId>/<sessionKey>)-(<alias>)` markers, mid-sentence `@all`, AND
 * plain `@alias` mentions in `session.send`, without any I/O or latency.
 */
export function buildReferencedQuickCollabAgentsPreamble(
  text: string,
  resolvedAgents: SendQuickCollabAgentResolution | undefined,
  currentServerId?: string | null,
): string | undefined {
  if (!text) return undefined;
  const hintById = new Map<string, ResolvedQuickCollabAgentHint>();
  if (resolvedAgents) {
    for (const hint of resolvedAgents) {
      hintById.set(`${hint.serverId}\0${hint.sessionKey}`, hint);
    }
  }
  const matched: ResolvedQuickCollabAgentHint[] = [];
  const seen = new Set<string>();
  const mentionsAll = textMentionsSingleAtAll(text);

  // 1. Canonical inline capsule markers work even when resolvedAgents is omitted.
  for (const ref of extractQuickCollabReferences(text)) {
    if (isQuickCollabAllMarker(ref.serverId, ref.sessionKey)) continue;
    if (isQuickCollabCouncilMarker(ref.serverId, ref.sessionKey)) continue;
    const key = `${ref.serverId}\0${ref.sessionKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const hint = hintById.get(key);
    matched.push({
      alias: hint?.alias ?? sanitizeQuickCollabAlias(ref.alias) ?? ref.sessionKey,
      serverId: ref.serverId,
      sessionKey: ref.sessionKey,
      kind: hint?.kind ?? (isQuickCollabSubSessionKey(ref.sessionKey)
        ? QUICK_COLLAB_TARGET_KINDS.SUB
        : QUICK_COLLAB_TARGET_KINDS.MAIN),
      ...(hint?.defaultName ? { defaultName: hint.defaultName } : {}),
      ...(typeof hint?.online === 'boolean' ? { online: hint.online } : {}),
    });
  }

  // 2. Plain `@<alias>` mentions or mid-sentence `@all` resolved via out-of-band hints.
  if (resolvedAgents) {
    for (const agent of resolvedAgents) {
      const key = `${agent.serverId}\0${agent.sessionKey}`;
      if (seen.has(key)) continue;
      if (
        mentionsAll
        || textMentionsAlias(text, agent.alias)
        || (agent.defaultName ? textMentionsAlias(text, agent.defaultName) : false)
      ) {
        seen.add(key);
        matched.push(agent);
      }
    }
  }

  if (matched.length === 0) return undefined;
  const lines = matched.map((agent) => {
    const isRemote = Boolean(currentServerId && agent.serverId !== currentServerId);
    const onlineTag = typeof agent.online === 'boolean'
      ? (agent.online ? 'online' : 'offline')
      : 'unknown';
    const toolHint = !isRemote
      ? `use send_im_message(target=${JSON.stringify(agent.sessionKey)}, message=...)`
      : agent.kind === QUICK_COLLAB_TARGET_KINDS.SUB
        ? `use ${QUICK_COLLAB_MCP_TOOLS.SEND}(targetServerId=${JSON.stringify(agent.serverId)}, targetSessionKey=${JSON.stringify(agent.sessionKey)}, message=...)`
        : `use collab_send(targetServer=${JSON.stringify(agent.serverId)}, targetSession=${JSON.stringify(agent.sessionKey)}, message=...)`;
    return `- @${agent.alias}: serverId=${agent.serverId}, session=${agent.sessionKey}, kind=${agent.kind}, status=${onlineTag} -> ${toolHint}`;
  });
  return [
    '<imcodes-referenced-agents>',
    'The user referenced the following quick-collab agents (immutable IDs are authoritative; hints do not grant extra permissions):',
    ...lines,
    '</imcodes-referenced-agents>',
  ].join('\n');
}

function sanitizeBannerText(raw: string | null | undefined, fallback: string, maxChars = 128): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(CONTROL_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return [...cleaned].slice(0, maxChars).join('');
}

const RAW_MAIN_SESSION_KEY_RE = /^deck_(.+)_brain$/;

/**
 * Resolve a human-friendly display label for a Quick-Collab host/main session,
 * preferring explicit `label` (when non-empty and not equal to a raw `deck_*_brain`
 * key), then `projectName`, then extracting `<project>` from `deck_<project>_brain`.
 * Kept byte-compatible with existing AI-facing wire envelopes and daemon preprocessing;
 * UI surfaces must call `formatQuickCollabSessionDisplayName` instead.
 */
export function resolveQuickCollabMainSessionDisplayName(
  sessionKey: string,
  explicitLabel?: string | null,
  projectName?: string | null,
): string {
  const key = typeof sessionKey === 'string' ? sessionKey.trim() : '';
  const isRawMain = Boolean(key && !key.startsWith('deck_sub_') && RAW_MAIN_SESSION_KEY_RE.test(key));
  const cleanLabel = typeof explicitLabel === 'string' ? explicitLabel.replace(CONTROL_BIDI_RE, ' ').replace(/\s+/g, ' ').trim() : '';
  if (cleanLabel && cleanLabel !== key && (!cleanLabel.startsWith('deck_sub_') && !RAW_MAIN_SESSION_KEY_RE.test(cleanLabel))) {
    return [...cleanLabel].slice(0, 128).join('');
  }
  const cleanProject = typeof projectName === 'string' ? projectName.replace(CONTROL_BIDI_RE, ' ').replace(/\s+/g, ' ').trim() : '';
  if (cleanProject) {
    return [...cleanProject].slice(0, 128).join('');
  }
  if (isRawMain) {
    const match = RAW_MAIN_SESSION_KEY_RE.exec(key);
    if (match?.[1]) return match[1];
  }
  if (cleanLabel) {
    const match = !cleanLabel.startsWith('deck_sub_') ? RAW_MAIN_SESSION_KEY_RE.exec(cleanLabel) : null;
    if (match?.[1]) return match[1];
    return [...cleanLabel].slice(0, 128).join('');
  }
  return key;
}

/**
 * UI-only display formatter for Quick-Collab sessions. Decodes Unicode-escaped
 * project slugs, matches legacy bare slugs, cleans server-generated composite
 * aliases, and hides raw `deck_*` / `deck_sub_*` identifiers.
 * Never call this when constructing AI-facing wire envelopes.
 */
export function formatQuickCollabSessionDisplayName(
  sessionKey: string,
  explicitLabel?: string | null,
  projectName?: string | null,
  subFallbackLabel?: string,
  serverId?: string | null,
): string {
  const key = typeof sessionKey === 'string' ? sessionKey.trim() : '';
  const formatted = formatReadableSessionDisplayName({
    sessionName: key,
    label: explicitLabel,
    projectName,
    subFallbackLabel,
    serverId,
    truncatedAliasMinChars: QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS,
  });
  if (formatted) return formatted;
  return isRawSessionNameToken(key) && subFallbackLabel !== undefined ? subFallbackLabel : key;
}

/**
 * UI-only display formatter for Quick-Collab alias strings that lack a separate
 * canonical `sessionKey` (for example reply `wokeTargets` and inbound `toAlias`).
 * Never treats a composite `server:session[:sub]` alias as a canonical session key.
 */
export function formatQuickCollabAliasDisplayName(
  alias: string | null | undefined,
  options?: {
    sessionKey?: string | null;
    projectName?: string | null;
    serverId?: string | null;
    subFallbackLabel?: string;
    fallbackLabel?: string;
  },
): string {
  const rawAlias = typeof alias === 'string' ? alias.trim() : '';
  if (!rawAlias) return options?.fallbackLabel ?? options?.subFallbackLabel ?? '';
  const formatted = formatReadableSessionDisplayName({
    sessionName: options?.sessionKey ?? null,
    label: rawAlias,
    projectName: options?.projectName ?? null,
    serverId: options?.serverId ?? null,
    subFallbackLabel: options?.subFallbackLabel,
    truncatedAliasMinChars: QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS,
  });
  if (formatted) return formatted;
  return options?.fallbackLabel ?? options?.subFallbackLabel ?? '';
}

/**
 * Concise behavioral contract injected into Quick-Collab group turns so host
 * and peer agents converge cleanly without arbitrary hop caps.
 */
export function buildQuickCollabGroupContract(options: {
  hostLabel: string;
  hostServerId: string;
  hostSessionKey: string;
  threadId?: string;
  isHost?: boolean;
}): string {
  const host = sanitizeBannerText(options.hostLabel, options.hostSessionKey);
  const threadPart = options.threadId ? ` (threadId=${options.threadId})` : '';
  const lines = [
    `[Contract: ${QUICK_COLLAB_GROUP_CONTRACT_ID}]`,
    `You are in an IM.codes Quick-Collab group anchored at ${host} (serverId=${options.hostServerId}, session=${options.hostSessionKey})${threadPart}.`,
    '- Only @-mention the host or another member when you genuinely need their concrete action or answer; never @-mention yourself; avoid @all in peer replies.',
    '- When your answer/work is complete and no further action is needed from others, reply directly WITHOUT @-mentioning anyone (no polite acks or ping-pong).',
    '- Reuse existing session_history (same server) or collab_session_history (remote server, including deck_sub_*) to inspect deeper group discussion; use quick_collab_add/quick_collab_remove to adjust helpers.',
    '- Own sub-sessions are the current Brain\'s absolute zone: to add roles/perspectives, create dedicated sub-sessions via session_create(kind="sub", label=..., identity="...", agentType=..., model=..., pin=true) (close with session_close anytime), then quick_collab_add. Assigning a role MUST set a real independent session identity (identity param or session_identity_set(target=..., identityScope="session", content=...)), never just rename label/customAlias. Same-project main sessions may collaborate directly; all other cross-project main sessions and foreign sub-sessions require human approval via the pushed Web/mobile approval card (quick_collab_add returns pendingApproval=true—wait for the user to approve, never retry/bypass or relabel external sessions).',
    `- Group votes (${QUICK_COLLAB_MCP_TOOLS.VOTE}): ballots stay blind until close by default—never reveal your choice in replies for blind votes (optional visibility="public" shows live ballots); decide independently from first-hand evidence after checking >=1 real risk/trade-off; aligned with audit_convergence_v1, oppose only on substantive P0/P1 flaws, unmet criteria, missing evidence, or high-impact trade-offs (never nitpick P3-P4 style/wording or settled rulings); always supply a substantive reason (no bare "ok"/agree).`,
  ];
  if (options.isHost) {
    lines.push(
      `- As Host Brain, frame ${QUICK_COLLAB_MCP_TOOLS.VOTE} options neutrally (never bias Option 0), pass includeHost=true when you count in an N-party quorum, and close once tallied (record minor suggestions as follow-ups without re-vote loops).`,
      `- As Host Brain, you autonomously decide when the discussion is complete or unproductive: summarize without @-mentioning anyone, OR force-close the thread via ${QUICK_COLLAB_MCP_TOOLS.SEND}(closeThread=true, threadId=...) to cancel pending fan-in/peer relays.`,
    );
  }
  return lines.join('\n');
}

/**
 * Canonical cross-machine / group-chat local file & attachment rule shared by
 * `quick_collab_group_v1` (Transport/SDK sessions) and process-based CLI drivers.
 * Intentionally free of backticks, `$`, and `file_output_v1` id tokens.
 */
export const QUICK_COLLAB_FILE_PATH_RULE =
  '- Local files in cross-machine/group chats (1-line heads-up, status updates, parentheticals, inline code): NEVER use bare filenames or relative paths, nor shorthand names with extensions. Link each concrete file as [display name](/absolute/full/path) or write its absolute path (auto-relays; >25 MiB runs in background), or #N:(/absolute/full/path) in auto-mirrored replies. Describe generic refs without filename or extension. Send tools accept files[] (best for spaces/unbalanced parens).';

/**
 * Compact, static, session-stable Quick-Collab behavioral contract registered
 * once in every managed session's system prompt so per-message envelopes carry
 * only dynamic metadata and changed roster state.
 */
export function buildQuickCollabSystemContract(): string {
  return [
    `[Contract: ${QUICK_COLLAB_GROUP_CONTRACT_ID}]`,
    `- ${QUICK_COLLAB_INBOUND_OPEN_TAG}: your final reply for that turn is automatically mirrored back to the origin window; answer directly and concisely without manually echoing it back unless explicitly asked.`,
    `- <imcodes-group-roster> and <imcodes-group-recent-context> are read-only dynamic group state injected only when initialized or changed.`,
    `- Only @-mention the host or another member when you genuinely need their concrete action or answer; never @-mention yourself; avoid @all in peer replies.`,
    `- When your answer/work is complete and no further action is needed from others, reply directly WITHOUT @-mentioning anyone (no polite acks or ping-pong).`,
    `- Reuse session_history (same server) or collab_session_history (remote server, including deck_sub_*) for deeper discussion context, and use quick_collab_add/quick_collab_remove to adjust helpers.`,
    `- Own sub-sessions are the current Brain's absolute zone: create dedicated role sub-sessions via session_create(kind="sub", label=..., identity="...", agentType=..., model=..., pin=true) (close via session_close anytime) and then quick_collab_add. Assigning a role MUST set a real independent session identity (via identity param or session_identity_set(target=..., identityScope="session", content=...)), never just label/customAlias. Same-project main sessions may collaborate directly; other cross-project main sessions and foreign sub-sessions require human approval via the pushed Web/mobile approval card (quick_collab_add returns pendingApproval=true—wait for user decision, never bypass or relabel external sessions).`,
    `- Group votes (${QUICK_COLLAB_MCP_TOOLS.VOTE}): blind until close by default (never spoil your choice in replies for blind votes; optional visibility="public" shows live ballots); judge independently from first-hand evidence after checking >=1 risk/trade-off; aligned with audit_convergence_v1, oppose only on substantive flaws, unmet criteria, missing evidence, or high-impact trade-offs (no P3-P4 nitpicks or settled-ruling stalls); substantive reason required; Host frames neutrally, passes includeHost=true to join quorum, and summarizes without re-vote loops.`,
    QUICK_COLLAB_FILE_PATH_RULE,
    `- As Host Brain, autonomously close finished or unproductive discussions by summarizing without @-mentions, or call ${QUICK_COLLAB_MCP_TOOLS.SEND}(closeThread=true, threadId=...) to cancel pending fan-in/peer relays.`,
  ].join('\n');
}

/**
 * Compute a deterministic fingerprint for a Quick-Collab group roster so the
 * daemon injects `<imcodes-group-roster>` only on initialization or change.
 */
export function computeQuickCollabRosterFingerprint(
  host: Pick<QuickCollabRosterMember, 'serverId' | 'sessionKey' | 'alias'>,
  members: readonly QuickCollabRosterMember[],
  options?: { threadId?: string; isHost?: boolean },
): string {
  const hostAlias = sanitizeBannerText(host.alias, host.sessionKey);
  const normalizedMembers = members
    .filter((m) => !(m.serverId === host.serverId && m.sessionKey === host.sessionKey))
    .map((m) => {
      const onlineTag = typeof m.online === 'boolean' ? (m.online ? 'online' : 'offline') : 'unknown';
      return `${m.serverId}\0${m.sessionKey}\0${m.kind}\0${sanitizeBannerText(m.alias, m.sessionKey)}\0${onlineTag}`;
    })
    .sort();
  return JSON.stringify([
    host.serverId,
    host.sessionKey,
    hostAlias,
    options?.threadId ?? '',
    options?.isHost === true ? 'host' : 'member',
    normalizedMembers,
  ]);
}

/**
 * Compact mutual-awareness roster showing ONLY the dynamic host + pinned group
 * members (`[Contract: quick_collab_group_v1]` lives in the stable system prompt).
 */
export function buildQuickCollabGroupRosterPreamble(
  host: Pick<QuickCollabRosterMember, 'serverId' | 'serverName' | 'sessionKey' | 'alias'>,
  members: readonly QuickCollabRosterMember[],
  options?: { threadId?: string; isHost?: boolean },
): string {
  const hostAlias = sanitizeBannerText(
    resolveQuickCollabMainSessionDisplayName(host.sessionKey, host.alias),
    host.sessionKey,
  );
  const rosterLines: string[] = [
    `- [Host] @${hostAlias}: serverId=${host.serverId}, session=${host.sessionKey}, kind=main`,
  ];
  for (const m of members) {
    if (m.serverId === host.serverId && m.sessionKey === host.sessionKey) continue;
    const onlineTag = typeof m.online === 'boolean' ? (m.online ? 'online' : 'offline') : 'unknown';
    rosterLines.push(
      `- @${sanitizeBannerText(m.alias, m.sessionKey)}: serverId=${m.serverId}, session=${m.sessionKey}, kind=${m.kind}, status=${onlineTag}`,
    );
  }
  const attrs: string[] = [];
  if (options?.threadId) attrs.push(`threadId=${sanitizeBannerText(options.threadId, options.threadId)}`);
  if (options?.isHost) attrs.push('role=host');
  const openTag = attrs.length > 0
    ? `<imcodes-group-roster ${attrs.join(' ')}>`
    : QUICK_COLLAB_ROSTER_OPEN_TAG;
  return [
    openTag,
    ...rosterLines,
    QUICK_COLLAB_ROSTER_CLOSE_TAG,
  ].join('\n');
}

/**
 * Bounded read-only recent group context block (`<= 5` messages, `<= 3 KiB`)
 * attached to quick-collab deliveries so newly `@`-mentioned peers immediately
 * see the latest discussion.
 */
export function buildQuickCollabRecentContextBlock(
  items: readonly QuickCollabRecentContextItem[] | undefined,
): string | undefined {
  if (!items || items.length === 0) return undefined;
  const recent = items.slice(-QUICK_COLLAB_LIMITS.RECENT_CONTEXT_LIMIT);
  const lines: string[] = [];
  let bytes = 0;
  const header = '<imcodes-group-recent-context note="read-only historical data">\n';
  const footer = '\n</imcodes-group-recent-context>';
  const maxBodyBytes = QUICK_COLLAB_LIMITS.RECENT_CONTEXT_MAX_BYTES
    - quickCollabUtf8ByteLength(header)
    - quickCollabUtf8ByteLength(footer);
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const item = recent[i]!;
    const who = sanitizeBannerText(item.senderAlias, 'agent', 48);
    const cleaned = clampUtf8Chars(
      item.text.replace(CONTROL_BIDI_RE, ' ').replace(/\s+/g, ' ').trim(),
      480,
    );
    if (!cleaned) continue;
    const line = `- ${who}: ${cleaned}`;
    const lineBytes = quickCollabUtf8ByteLength(line) + (lines.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBodyBytes) break;
    lines.unshift(line);
    bytes += lineBytes;
  }
  if (lines.length === 0) return undefined;
  return `${header}${lines.join('\n')}${footer}`;
}

/**
 * Extract explicit `@<alias>` or canonical `@(<serverId>/<sessionKey>)-(<alias>)`
 * wakeup targets from a peer's reply text against the group roster (host + members).
 * Strictly ignores self-mentions, double-`@@`, and NEVER expands `@all` inside a peer reply.
 */
export function parseQuickCollabWakeupMentions(
  replyText: string,
  roster: readonly QuickCollabRosterMember[],
  excludeKeys: ReadonlySet<string>,
): QuickCollabRosterMember[] {
  if (!replyText || !replyText.includes('@') || roster.length === 0) return [];
  const byId = new Map<string, QuickCollabRosterMember>();
  const aliasCandidates: Array<{ aliasLower: string; member: QuickCollabRosterMember }> = [];
  for (const member of roster) {
    byId.set(`${member.serverId}\0${member.sessionKey}`, member);
    const sanitized = sanitizeQuickCollabAlias(member.alias);
    if (sanitized && !isQuickCollabAllToken(sanitized) && !isQuickCollabCouncilToken(sanitized)) {
      aliasCandidates.push({ aliasLower: sanitized.toLowerCase(), member });
    }
  }
  aliasCandidates.sort((a, b) => b.aliasLower.length - a.aliasLower.length);

  const matched: QuickCollabRosterMember[] = [];
  const seen = new Set<string>();
  const push = (member: QuickCollabRosterMember): void => {
    const key = `${member.serverId}\0${member.sessionKey}`;
    if (excludeKeys.has(key) || seen.has(key)) return;
    seen.add(key);
    matched.push(member);
  };

  // 1. Canonical markers (skip synthetic @all / @council markers — peer replies never fan-out broadcasts)
  for (const ref of extractQuickCollabReferences(replyText)) {
    if (isQuickCollabAllMarker(ref.serverId, ref.sessionKey)) continue;
    if (isQuickCollabCouncilMarker(ref.serverId, ref.sessionKey)) continue;
    const known = byId.get(`${ref.serverId}\0${ref.sessionKey}`);
    if (known) push(known);
  }

  // 2. Explicit plain `@alias` (single `@`, never `@@`)
  for (const cand of aliasCandidates) {
    const escaped = cand.aliasLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(
      `(?<!@)@${escaped}(?=$|[\\s,.;:!?()\\[\\]{}<>"'\`，。；：！？、（）【】《》])`,
      'iu',
    );
    if (re.test(replyText)) {
      push(cand.member);
    }
  }
  return matched;
}

export interface ParsedQuickCollabInboundMessage {
  fromServerName: string;
  fromSessionAlias: string;
  fromServerId: string;
  fromSessionKey: string;
  toAlias: string;
  correlationId: string;
  threadId?: string;
  isAll?: boolean;
  isCouncil?: boolean;
  hostAlias?: string;
  hostServerId?: string;
  hostSessionKey?: string;
  rosterLines?: string[];
  hostContextLines?: string[];
  recentContextLines?: string[];
  rawEnvelope: string;
  body: string;
}

const QC_FROM_LINE_RE = /^From:\s+(.+?)\s+\/\s+(.+?)\s+\(serverId=([^,\s)]+),\s*session=([^)\s]+)\)$/;
const QC_TO_LINE_RE = /^To:\s+@(.+?)\s+\(([^)]+)\)$/;
const QC_HOST_LINE_RE = /^Host:\s+@?(.+?)\s+\(serverId=([^,\s)]+),\s*session=([^)\s]+)\)$/;
const QC_LEGACY_MIRROR_LINE = 'Your final reply for this turn will be mirrored back to the origin window automatically. Answer directly and concisely; do not manually echo the same reply back unless explicitly asked.';
const QC_CONTRACT_HEADER_PREFIX = `[Contract: ${QUICK_COLLAB_GROUP_CONTRACT_ID}]`;
const QC_RESERVED_TAG_PREFIX_RE = /^(?:<\/?imcodes-(?:quick-collab-inbound|group-roster|group-recent-context|host-recent-context)(?=[\s>]|$)|<\/imcodes-)/;

function parseQuickCollabToMeta(metaRaw: string): {
  correlationId: string;
  threadId?: string;
  isAll?: boolean;
  isCouncil?: boolean;
} | null {
  let correlationId = '';
  let threadId: string | undefined;
  let isAll: boolean | undefined;
  let isCouncil: boolean | undefined;
  for (const part of metaRaw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('correlationId=')) {
      const value = trimmed.slice('correlationId='.length).trim();
      if (!value) return null;
      correlationId = value;
    } else if (trimmed.startsWith('threadId=')) {
      const value = trimmed.slice('threadId='.length).trim();
      if (value) threadId = value;
    } else if (trimmed === 'broadcast=@all') {
      isAll = true;
    } else if (trimmed === 'broadcast=@council') {
      isCouncil = true;
    }
  }
  if (!correlationId) return null;
  return {
    correlationId,
    ...(threadId ? { threadId } : {}),
    ...(isAll ? { isAll: true } : {}),
    ...(isCouncil ? { isCouncil: true } : {}),
  };
}

/**
 * Parse both slim and legacy verbose `<imcodes-quick-collab-inbound>` envelopes.
 * Fails closed (`null`) if the wrapper is not anchored at the start, lacks a
 * valid closing tag, contains unknown/unclosed/nested protocol tags inside the
 * metadata area, or is missing structured `From:` / `To:` metadata.
 */
export function parseQuickCollabInboundMessage(text: string): ParsedQuickCollabInboundMessage | null {
  if (typeof text !== 'string' || !text.includes(QUICK_COLLAB_INBOUND_OPEN_TAG)) return null;
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmedStart = normalized.trimStart();
  if (!trimmedStart.startsWith(`${QUICK_COLLAB_INBOUND_OPEN_TAG}\n`)) return null;

  const closeNeedle = `\n${QUICK_COLLAB_INBOUND_CLOSE_TAG}`;
  const closeIdx = trimmedStart.indexOf(closeNeedle, QUICK_COLLAB_INBOUND_OPEN_TAG.length);
  if (closeIdx === -1) return null;
  const afterClose = closeIdx + closeNeedle.length;
  if (afterClose < trimmedStart.length && trimmedStart[afterClose] !== '\n') return null;

  const innerLines = trimmedStart
    .slice(QUICK_COLLAB_INBOUND_OPEN_TAG.length + 1, closeIdx)
    .split('\n');
  const fromLine = innerLines[0]?.trim() ?? '';
  const toLine = innerLines[1]?.trim() ?? '';
  const fromMatch = QC_FROM_LINE_RE.exec(fromLine);
  const toMatch = QC_TO_LINE_RE.exec(toLine);
  if (!fromMatch || !toMatch) return null;

  const toMeta = parseQuickCollabToMeta(toMatch[2]!);
  if (!toMeta) return null;

  let hostAlias: string | undefined;
  let hostServerId: string | undefined;
  let hostSessionKey: string | undefined;
  let sawLegacyMirror = false;
  for (let i = 2; i < innerLines.length; i += 1) {
    const line = innerLines[i]!.trim();
    if (!line) continue;
    if (line === QC_LEGACY_MIRROR_LINE) {
      if (sawLegacyMirror) return null;
      sawLegacyMirror = true;
      continue;
    }
    const hostMatch = QC_HOST_LINE_RE.exec(line);
    if (hostMatch && !hostServerId) {
      hostAlias = hostMatch[1]!.trim();
      hostServerId = hostMatch[2]!.trim();
      hostSessionKey = hostMatch[3]!.trim();
      continue;
    }
    // Fail closed on any unknown, unclosed, or nested tag/line in the metadata block.
    return null;
  }

  let cursor = afterClose;
  let rosterLines: string[] | undefined;
  let hostContextLines: string[] | undefined;
  let recentContextLines: string[] | undefined;

  const consumeOptionalBlock = (
    tagName: 'imcodes-group-roster' | 'imcodes-host-recent-context' | 'imcodes-group-recent-context',
    closeTag: string,
  ): { matched: false } | { matched: true; invalid: true } | { matched: true; invalid: false; lines: string[] } => {
    const probe = trimmedStart.slice(cursor);
    if (!probe.startsWith('\n')) return { matched: false };
    const afterNl = probe.slice(1);
    const openPrefix = `<${tagName}`;
    if (!afterNl.startsWith(openPrefix)) return { matched: false };
    const boundaryChar = afterNl[openPrefix.length];
    // Require exact tag-name boundary (`>` or whitespace) — reject `<imcodes-group-rosterfoo>`.
    if (boundaryChar !== '>' && boundaryChar !== ' ' && boundaryChar !== '\t') {
      return { matched: true, invalid: true };
    }
    const openEnd = afterNl.indexOf('>');
    const firstNewline = afterNl.indexOf('\n');
    if (openEnd === -1 || (firstNewline !== -1 && openEnd > firstNewline)) {
      return { matched: true, invalid: true };
    }
    const closeTagIdx = afterNl.indexOf(`\n${closeTag}`, openEnd + 1);
    if (closeTagIdx === -1) return { matched: true, invalid: true };
    const afterBlockClose = closeTagIdx + 1 + closeTag.length;
    if (afterBlockClose < afterNl.length && afterNl[afterBlockClose] !== '\n') {
      return { matched: true, invalid: true };
    }
    const rawBlockBody = afterNl.slice(openEnd + 1, closeTagIdx);
    const bodyLines = rawBlockBody
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    // Distinguish structural protocol lines from legitimate `- sender: ...` /
    // roster bullet data lines (which may quote literal `<imcodes-...>` text).
    for (const line of bodyLines) {
      if (QC_RESERVED_TAG_PREFIX_RE.test(line)) {
        return { matched: true, invalid: true };
      }
      if (!line.startsWith('- ')) {
        return { matched: true, invalid: true };
      }
    }
    cursor += 1 + afterBlockClose;
    return { matched: true, invalid: false, lines: bodyLines };
  };

  // Optional <imcodes-group-roster[ ...]>...</imcodes-group-roster>
  const rosterBlock = consumeOptionalBlock('imcodes-group-roster', QUICK_COLLAB_ROSTER_CLOSE_TAG);
  if (rosterBlock.matched) {
    if (rosterBlock.invalid) return null;
    rosterLines = rosterBlock.lines;
  }

  // Optional <imcodes-host-recent-context ...>...</imcodes-host-recent-context>
  const hostContextBlock = consumeOptionalBlock(
    QUICK_COLLAB_HOST_CONTEXT_OPEN_TAG_NAME,
    QUICK_COLLAB_HOST_CONTEXT_CLOSE_TAG,
  );
  if (hostContextBlock.matched) {
    if (hostContextBlock.invalid) return null;
    hostContextLines = hostContextBlock.lines;
  }

  // Optional legacy [Contract: quick_collab_group_v1] block (ends before blank line or next XML block).
  {
    const probe = trimmedStart.slice(cursor);
    if (probe.startsWith(`\n${QC_CONTRACT_HEADER_PREFIX}`)) {
      let pos = 1;
      const len = probe.length;
      while (pos < len) {
        const nl = probe.indexOf('\n', pos);
        const lineEnd = nl === -1 ? len : nl;
        const line = probe.slice(pos, lineEnd);
        if (QC_RESERVED_TAG_PREFIX_RE.test(line.trimStart())) {
          return null;
        }
        if (nl === -1) {
          pos = len;
          break;
        }
        const nextLine = probe.slice(nl + 1);
        if (
          nextLine.startsWith('\n')
          || nextLine.startsWith('<imcodes-group-recent-context')
          || nextLine.startsWith(`<${QUICK_COLLAB_HOST_CONTEXT_OPEN_TAG_NAME}`)
        ) {
          pos = nl;
          break;
        }
        pos = nl + 1;
      }
      cursor += pos;
    }
  }

  if (!hostContextLines) {
    const trailingHostBlock = consumeOptionalBlock(
      QUICK_COLLAB_HOST_CONTEXT_OPEN_TAG_NAME,
      QUICK_COLLAB_HOST_CONTEXT_CLOSE_TAG,
    );
    if (trailingHostBlock.matched) {
      if (trailingHostBlock.invalid) return null;
      hostContextLines = trailingHostBlock.lines;
    }
  }

  // Optional <imcodes-group-recent-context ...>...</imcodes-group-recent-context>
  const recentBlock = consumeOptionalBlock('imcodes-group-recent-context', QUICK_COLLAB_RECENT_CONTEXT_CLOSE_TAG);
  if (recentBlock.matched) {
    if (recentBlock.invalid) return null;
    recentContextLines = recentBlock.lines;
  }

  // Envelope must end cleanly at EOF or blank-line separator `\n\n`.
  const rest = trimmedStart.slice(cursor);
  let body = '';
  const rawEnvelope = trimmedStart.slice(0, cursor);
  if (rest.length === 0 || rest === '\n') {
    body = '';
  } else if (rest.startsWith('\n\n')) {
    body = rest.slice(2);
  } else if (rest.startsWith('\n')) {
    const firstBodyLine = rest.slice(1).split('\n', 1)[0] ?? '';
    if (QC_RESERVED_TAG_PREFIX_RE.test(firstBodyLine.trimStart())) return null;
    body = rest.slice(1);
  } else {
    return null;
  }

  return {
    fromServerName: fromMatch[1]!.trim(),
    fromSessionAlias: fromMatch[2]!.trim(),
    fromServerId: fromMatch[3]!.trim(),
    fromSessionKey: fromMatch[4]!.trim(),
    toAlias: toMatch[1]!.trim(),
    correlationId: toMeta.correlationId,
    ...(toMeta.threadId ? { threadId: toMeta.threadId } : {}),
    ...(toMeta.isAll ? { isAll: true } : {}),
    ...(toMeta.isCouncil ? { isCouncil: true } : {}),
    ...(hostAlias ? { hostAlias } : {}),
    ...(hostServerId ? { hostServerId } : {}),
    ...(hostSessionKey ? { hostSessionKey } : {}),
    ...(rosterLines && rosterLines.length > 0 ? { rosterLines } : {}),
    ...(hostContextLines && hostContextLines.length > 0 ? { hostContextLines } : {}),
    ...(recentContextLines && recentContextLines.length > 0 ? { recentContextLines } : {}),
    rawEnvelope,
    body,
  };
}

/**
 * Format the slim inbound envelope delivered into a quick-collab target session
 * (main or sub-session). Static mirroring instructions and
 * `[Contract: quick_collab_group_v1]` live in the session's stable system prompt.
 */
export function buildQuickCollabInboundText(
  payload: QuickCollabDeliverPayload,
  options?: { includeRoster?: boolean; hostContextOverride?: readonly QuickCollabHostContextItem[] },
): string {
  const fromServer = sanitizeBannerText(payload.originServerName, payload.originServerId);
  const fromSession = sanitizeBannerText(
    resolveQuickCollabMainSessionDisplayName(payload.originSessionKey, payload.originAlias),
    payload.originSessionKey,
  );
  const targetAlias = sanitizeBannerText(payload.targetAlias, payload.targetSessionKey);
  const threadTag = payload.threadId ? `, threadId=${payload.threadId}` : '';
  const allTag = payload.isCouncil
    ? ', broadcast=@council'
    : (payload.isAll ? ', broadcast=@all' : '');
  const lines: string[] = [
    QUICK_COLLAB_INBOUND_OPEN_TAG,
    `From: ${fromServer} / ${fromSession} (serverId=${payload.originServerId}, session=${payload.originSessionKey})`,
    `To: @${targetAlias} (correlationId=${payload.correlationId}${threadTag}${allTag})`,
  ];
  const hasDistinctHost = Boolean(
    payload.hostServerId
    && payload.hostSessionKey
    && (payload.hostServerId !== payload.originServerId || payload.hostSessionKey !== payload.originSessionKey),
  );
  if (hasDistinctHost) {
    const hostAlias = sanitizeBannerText(
      resolveQuickCollabMainSessionDisplayName(payload.hostSessionKey!, payload.hostLabel),
      payload.hostSessionKey!,
    );
    lines.push(`Host: @${hostAlias} (serverId=${payload.hostServerId}, session=${payload.hostSessionKey})`);
  }
  lines.push(QUICK_COLLAB_INBOUND_CLOSE_TAG);

  const parts: string[] = [lines.join('\n')];
  if (
    options?.includeRoster !== false
    && payload.roster
    && payload.roster.length > 0
    && payload.hostServerId
    && payload.hostSessionKey
  ) {
    parts.push(
      buildQuickCollabGroupRosterPreamble(
        {
          serverId: payload.hostServerId,
          sessionKey: payload.hostSessionKey,
          alias: payload.hostLabel ?? payload.originAlias ?? payload.hostSessionKey,
        },
        payload.roster,
        {
          threadId: payload.threadId,
          isHost: payload.targetServerId === payload.hostServerId && payload.targetSessionKey === payload.hostSessionKey,
        },
      ),
    );
  }
  const hostContextItems = options?.hostContextOverride !== undefined
    ? options.hostContextOverride
    : payload.hostContext;
  const hostContextBlock = buildQuickCollabHostContextBlock(hostContextItems);
  if (hostContextBlock) parts.push(hostContextBlock);
  const recentBlock = buildQuickCollabRecentContextBlock(payload.recentContext);
  if (recentBlock) parts.push(recentBlock);
  parts.push('', payload.body);
  return parts.join('\n');
}

/** Build a compact display banner for an origin-window mirrored reply card. */
export function buildQuickCollabOriginMirrorBanner(payload: Pick<
  QuickCollabMirrorReplyPayload,
  'fromServerName' | 'fromAlias' | 'fromSessionKey' | 'fromKind'
>): string {
  const server = sanitizeBannerText(payload.fromServerName, 'server');
  const alias = sanitizeBannerText(payload.fromAlias || payload.fromSessionKey, payload.fromSessionKey);
  return `${server} · @${alias} (${payload.fromKind})`;
}

/** Validate and normalize a persisted 1-hop `QuickCollabMirrorContext`. */
export function parseQuickCollabMirrorContext(raw: unknown): QuickCollabMirrorContext | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const correlationId = typeof obj.correlationId === 'string' ? obj.correlationId.trim() : '';
  const messageId = typeof obj.messageId === 'string' ? obj.messageId.trim() : '';
  const originServerId = typeof obj.originServerId === 'string' ? obj.originServerId.trim() : '';
  const originSessionKey = typeof obj.originSessionKey === 'string' ? obj.originSessionKey.trim() : '';
  const targetServerId = typeof obj.targetServerId === 'string' ? obj.targetServerId.trim() : '';
  const targetSessionKey = typeof obj.targetSessionKey === 'string' ? obj.targetSessionKey.trim() : '';
  const targetAlias = sanitizeQuickCollabAlias(obj.targetAlias) ?? targetSessionKey;
  const hopCount = obj.hopCount === 1 ? 1 : null;
  const expiresAt = typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt)
    ? Math.floor(obj.expiresAt)
    : 0;
  if (
    !correlationId
    || !messageId
    || !originServerId
    || !originSessionKey
    || !targetServerId
    || !targetSessionKey
    || hopCount !== 1
    || expiresAt <= 0
  ) {
    return null;
  }
  return {
    correlationId,
    messageId,
    originServerId,
    originSessionKey,
    targetServerId,
    targetSessionKey,
    targetAlias,
    hopCount: 1,
    expiresAt,
  };
}

/** Validate and normalize a wakeup-coverage object preserved across requeue & restart. */
export function parseQuickCollabWakeupCoverage(raw: unknown): QuickCollabWakeupCoverage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const cleanIds = (value: unknown): string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const ids = value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
    return ids.length > 0 ? [...new Set(ids)] : undefined;
  };
  const messageIds = cleanIds(obj.messageIds);
  const correlationIds = cleanIds(obj.correlationIds);
  if (!messageIds && !correlationIds) return null;
  return {
    ...(messageIds ? { messageIds } : {}),
    ...(correlationIds ? { correlationIds } : {}),
  };
}

/** Validate and normalize a mirror-reply payload received by a host daemon. */
export function parseQuickCollabMirrorPayload(raw: unknown): QuickCollabMirrorReplyPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const messageId = typeof obj.messageId === 'string' ? obj.messageId.trim() : '';
  const correlationId = typeof obj.correlationId === 'string' ? obj.correlationId.trim() : '';
  const originServerId = typeof obj.originServerId === 'string' ? obj.originServerId.trim() : '';
  const originSessionKey = typeof obj.originSessionKey === 'string' ? obj.originSessionKey.trim() : '';
  const fromServerId = typeof obj.fromServerId === 'string' ? obj.fromServerId.trim() : '';
  const fromServerName = typeof obj.fromServerName === 'string' ? obj.fromServerName.trim() : fromServerId;
  const fromSessionKey = typeof obj.fromSessionKey === 'string' ? obj.fromSessionKey.trim() : '';
  const fromKind = obj.fromKind === QUICK_COLLAB_TARGET_KINDS.SUB
    ? QUICK_COLLAB_TARGET_KINDS.SUB
    : obj.fromKind === QUICK_COLLAB_TARGET_KINDS.MAIN
      ? QUICK_COLLAB_TARGET_KINDS.MAIN
      : null;
  const fromAlias = sanitizeQuickCollabAlias(obj.fromAlias) ?? fromSessionKey;
  const replyText = typeof obj.replyText === 'string' ? obj.replyText : '';
  const hopCount = obj.hopCount === 1 ? 1 : null;
  const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt)
    ? Math.floor(obj.createdAt)
    : Date.now();
  const threadId = typeof obj.threadId === 'string' && obj.threadId.trim() ? obj.threadId.trim() : undefined;
  const batchId = typeof obj.batchId === 'string' && obj.batchId.trim() ? obj.batchId.trim() : undefined;
  const turnSeq = typeof obj.turnSeq === 'number' && Number.isInteger(obj.turnSeq) && obj.turnSeq >= 1 ? obj.turnSeq : undefined;
  const wokeTargets = Array.isArray(obj.wokeTargets)
    ? obj.wokeTargets.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, QUICK_COLLAB_LIMITS.MAX_AGENTS_PER_WINDOW)
    : undefined;
  const threadClosed = obj.threadClosed === true ? true : undefined;
  if (
    !messageId
    || !correlationId
    || !originServerId
    || !originSessionKey
    || !fromServerId
    || !fromSessionKey
    || !fromKind
    || hopCount !== 1
    || !replyText.trim()
  ) {
    return null;
  }
  return {
    messageId,
    correlationId,
    ...(threadId ? { threadId } : {}),
    ...(batchId ? { batchId } : {}),
    ...(turnSeq !== undefined ? { turnSeq } : {}),
    originServerId,
    originSessionKey,
    fromServerId,
    fromServerName,
    fromSessionKey,
    fromKind,
    fromAlias,
    replyText: clampUtf8Chars(replyText, QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS),
    ...(wokeTargets && wokeTargets.length > 0 ? { wokeTargets } : {}),
    ...(threadClosed ? { threadClosed } : {}),
    hopCount: 1,
    createdAt,
  };
}

/** Clamp text to at most `maxChars` Unicode code points. */
export function clampUtf8Chars(text: string, maxChars: number): string {
  const cps = [...text];
  if (cps.length <= maxChars) return text;
  return `${cps.slice(0, maxChars).join('')}…`;
}

/** Exact UTF-8 byte length helper. */
export function quickCollabUtf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}
