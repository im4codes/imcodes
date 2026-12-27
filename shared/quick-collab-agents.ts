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

export const QUICK_COLLAB_API_PATH = '/api/quick-collab' as const;
export const QUICK_COLLAB_MARKER_PREFIX = '@(' as const;
export const QUICK_COLLAB_SEND_FIELD = 'resolvedQuickCollabAgents' as const;
export const QUICK_COLLAB_NOTIFY_CHANNEL = 'imcodes_quick_collab' as const;
export const QUICK_COLLAB_GROUP_CONTRACT_ID = 'quick_collab_group_v1' as const;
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
} as const);

export type QuickCollabMcpToolName =
  (typeof QUICK_COLLAB_MCP_TOOLS)[keyof typeof QUICK_COLLAB_MCP_TOOLS];

export const QUICK_COLLAB_MCP_TOOL_NAME_LIST = Object.freeze([
  QUICK_COLLAB_MCP_TOOLS.LIST,
  QUICK_COLLAB_MCP_TOOLS.ADD,
  QUICK_COLLAB_MCP_TOOLS.REMOVE,
  QUICK_COLLAB_MCP_TOOLS.SEND,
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
} as const);
export type QuickCollabNotifyKind =
  (typeof QUICK_COLLAB_NOTIFY_KINDS)[keyof typeof QUICK_COLLAB_NOTIFY_KINDS];

export const QUICK_COLLAB_ERRORS = Object.freeze({
  INVALID_REQUEST: 'quick_collab_invalid_request',
  TARGET_NOT_FOUND: 'quick_collab_target_not_found',
  FORBIDDEN: 'quick_collab_forbidden',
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

export interface QuickCollabDeliverPayload {
  messageId: string;
  correlationId: string;
  threadId?: string;
  batchId?: string;
  wakeHostOnReply?: boolean;
  isAll?: boolean;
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
  roster?: QuickCollabRosterMember[];
  recentContext?: QuickCollabRecentContextItem[];
  hopCount: 1;
  expiresAt: number;
  createdAt: number;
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
  wakeHostOnReply?: boolean;
  originServerId: string;
  originSessionKey: string;
  displayText: string;
  body: string;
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
}

export interface QuickCollabSendTargetInput {
  serverId: string;
  sessionKey: string;
  alias?: string;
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
): ParsedLeadingQuickCollabMentions<T> {
  // Strictly ignore double-`@` P2P commands (e.g. `@@all(review)`) so quick-collab `@all` never collides.
  if (!text || text.trimStart().startsWith('@@')) {
    return { targets: [], body: text, displayText: text };
  }
  const activeMembers = members.filter((m) => m.missing !== true);
  const byId = new Map<string, T>();
  const candidates: Array<{ aliasLower: string; member: T }> = [];
  for (const member of members) {
    byId.set(`${member.serverId}\0${member.sessionKey}`, member);
    const eff = sanitizeQuickCollabAlias(member.effectiveAlias);
    if (eff) candidates.push({ aliasLower: eff.toLowerCase(), member });
    const def = sanitizeQuickCollabAlias(member.defaultName);
    if (def && (!eff || def.toLowerCase() !== eff.toLowerCase())) {
      candidates.push({ aliasLower: def.toLowerCase(), member });
    }
  }
  candidates.sort((a, b) => b.aliasLower.length - a.aliasLower.length);
  const allAliasesSorted = [...QUICK_COLLAB_ALL_ALIASES].sort((a, b) => b.length - a.length);

  let pos = 0;
  let isAll = false;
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

    // 1. Canonical clickable capsule marker: @(<serverId>/<sessionKey>)-(<alias>) or @(all/all)-(<label>)
    if (text.startsWith(QUICK_COLLAB_MARKER_PREFIX, pos)) {
      const scan = scanQuickCollabReferenceAt(text, pos);
      if (scan.matched && isTokenBoundaryChar(text[scan.end])) {
        if (isQuickCollabAllMarker(scan.serverId, scan.sessionKey)) {
          isAll = true;
          for (const m of activeMembers) pushMember(m);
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

    // 2. Leading plain `@all` / localized alias (e.g. `@所有人`) expanding to ALL active pinned members
    const afterAt = pos + 1;
    const lowerSlice = text.slice(afterAt).toLowerCase();
    const matchedAllAlias = allAliasesSorted.find((alias) => {
      if (!lowerSlice.startsWith(alias.toLowerCase())) return false;
      return isTokenBoundaryChar(text[afterAt + alias.length]);
    });
    if (matchedAllAlias && activeMembers.length > 0) {
      isAll = true;
      for (const m of activeMembers) pushMember(m);
      pos = afterAt + matchedAllAlias.length;
      if (pos < text.length && (text[pos] === ',' || text[pos] === '，' || text[pos] === ':' || text[pos] === '：')) {
        pos += 1;
      }
      continue;
    }

    // 3. Plain typed `@<alias>` matching pinned window members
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

  if (targets.length === 0) {
    return { targets: [], body: text, displayText: text };
  }
  const body = text.slice(pos).trim();
  return { targets, body, displayText: text, ...(isAll ? { isAll: true } : {}) };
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
  ];
  if (options.isHost) {
    lines.push(
      `- As Host Brain, you autonomously decide when the discussion is complete or unproductive: summarize without @-mentioning anyone, OR force-close the thread via ${QUICK_COLLAB_MCP_TOOLS.SEND}(closeThread=true, threadId=...) to cancel pending fan-in/peer relays.`,
    );
  }
  return lines.join('\n');
}

/**
 * Compact mutual-awareness roster showing the host + all pinned group members
 * alongside `[Contract: quick_collab_group_v1]`.
 */
export function buildQuickCollabGroupRosterPreamble(
  host: Pick<QuickCollabRosterMember, 'serverId' | 'serverName' | 'sessionKey' | 'alias'>,
  members: readonly QuickCollabRosterMember[],
  options?: { threadId?: string; isHost?: boolean },
): string {
  const hostAlias = sanitizeBannerText(host.alias, host.sessionKey);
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
  return [
    '<imcodes-group-roster>',
    ...rosterLines,
    '</imcodes-group-roster>',
    buildQuickCollabGroupContract({
      hostLabel: hostAlias,
      hostServerId: host.serverId,
      hostSessionKey: host.sessionKey,
      threadId: options?.threadId,
      isHost: options?.isHost,
    }),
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
    if (sanitized && !isQuickCollabAllToken(sanitized)) {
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

  // 1. Canonical markers (skip synthetic @all marker — peer replies never fan-out @all)
  for (const ref of extractQuickCollabReferences(replyText)) {
    if (isQuickCollabAllMarker(ref.serverId, ref.sessionKey)) continue;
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

/**
 * Format the inbound message delivered into a quick-collab target session
 * (main or sub-session), including mutual group roster, bounded recent context,
 * and `[Contract: quick_collab_group_v1]` when present.
 */
export function buildQuickCollabInboundText(payload: QuickCollabDeliverPayload): string {
  const fromServer = sanitizeBannerText(payload.originServerName, payload.originServerId);
  const fromSession = sanitizeBannerText(payload.originAlias || payload.originSessionKey, payload.originSessionKey);
  const targetAlias = sanitizeBannerText(payload.targetAlias, payload.targetSessionKey);
  const threadTag = payload.threadId ? `, threadId=${payload.threadId}` : '';
  const allTag = payload.isAll ? ', broadcast=@all' : '';
  const parts: string[] = [
    '<imcodes-quick-collab-inbound>',
    `From: ${fromServer} / ${fromSession} (serverId=${payload.originServerId}, session=${payload.originSessionKey})`,
    `To: @${targetAlias} (correlationId=${payload.correlationId}${threadTag}${allTag})`,
    'Your final reply for this turn will be mirrored back to the origin window automatically. Answer directly and concisely; do not manually echo the same reply back unless explicitly asked.',
    '</imcodes-quick-collab-inbound>',
  ];
  if (payload.roster && payload.roster.length > 0 && payload.hostServerId && payload.hostSessionKey) {
    parts.push(
      buildQuickCollabGroupRosterPreamble(
        {
          serverId: payload.hostServerId,
          sessionKey: payload.hostSessionKey,
          alias: payload.hostLabel ?? payload.originAlias ?? payload.hostSessionKey,
        },
        payload.roster,
        { threadId: payload.threadId, isHost: payload.targetServerId === payload.hostServerId && payload.targetSessionKey === payload.hostSessionKey },
      ),
    );
  }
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
