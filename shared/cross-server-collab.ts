import { neutralizeAgentDelegationEnvelopeMarkers } from './agent-delegation.js';
import { isDiscoverableInterAgentSession } from './session-scope.js';

export const COLLAB_API_PATH = '/api/collab' as const;

export const COLLAB_MCP_TOOLS = Object.freeze({
  LIST_TARGETS: 'collab_list_targets',
  LIST_TASKS: 'collab_list_tasks',
  SEND: 'collab_send',
} as const);

export type CollabMcpToolName = (typeof COLLAB_MCP_TOOLS)[keyof typeof COLLAB_MCP_TOOLS];

export const COLLAB_MCP_TOOL_NAME_LIST = Object.freeze([
  COLLAB_MCP_TOOLS.LIST_TARGETS,
  COLLAB_MCP_TOOLS.LIST_TASKS,
  COLLAB_MCP_TOOLS.SEND,
] as const);

export const COLLAB_WS_MSG = Object.freeze({
  DELIVER: 'collab.deliver',
  ACK: 'collab.ack',
} as const);

export const COLLAB_NOTIFY_CHANNEL = 'imcodes_cross_server_collab' as const;

export const COLLAB_LIMITS = Object.freeze({
  MAX_BODY_BYTES: 32 * 1024,
  MAX_PROJECT_CHARS: 256,
  MAX_SERVER_CHARS: 128,
  MAX_SESSION_CHARS: 128,
  MAX_ID_CHARS: 128,
  DEFAULT_TASK_LIMIT: 25,
  MAX_TASK_LIMIT: 100,
  DEFAULT_PENDING_LIMIT: 50,
  MAX_PENDING_LIMIT: 200,
  DEFAULT_MESSAGE_TTL_MS: 7 * 24 * 60 * 60 * 1000,
} as const);

export const COLLAB_MESSAGE_STATUS = Object.freeze({
  PENDING: 'pending',
  DELIVERED: 'delivered',
  EXPIRED: 'expired',
} as const);
export type CollabMessageStatus = (typeof COLLAB_MESSAGE_STATUS)[keyof typeof COLLAB_MESSAGE_STATUS];

export const COLLAB_SEND_OUTCOMES = Object.freeze({
  DISPATCHED: 'dispatched',
  QUEUED_OFFLINE: 'queued_offline',
} as const);
export type CollabSendOutcome = (typeof COLLAB_SEND_OUTCOMES)[keyof typeof COLLAB_SEND_OUTCOMES];

export const COLLAB_ERRORS = Object.freeze({
  PARTICIPANT_FORBIDDEN: 'collab_participant_forbidden',
  SOURCE_SHARED_BLOCKED: 'collab_source_shared_blocked',
  TARGET_SHARED_BLOCKED: 'collab_target_shared_blocked',
  CONTROLLED_BLOCKED: 'collab_controlled_node_blocked',
  TARGET_NOT_FOUND: 'collab_target_not_found',
  TARGET_AMBIGUOUS: 'collab_target_ambiguous',
  SESSION_NOT_FOUND: 'collab_session_not_found',
  SESSION_AMBIGUOUS: 'collab_session_ambiguous',
  BODY_TOO_LARGE: 'collab_body_too_large',
  INVALID_REQUEST: 'collab_invalid_request',
  IDEMPOTENCY_CONFLICT: 'collab_idempotency_conflict',
  MESSAGE_NOT_FOUND: 'collab_message_not_found',
} as const);
export type CollabErrorCode = (typeof COLLAB_ERRORS)[keyof typeof COLLAB_ERRORS];

export interface CollabTargetSession {
  name: string;
  projectName: string;
  projectDir: string;
  role: string;
  agentType: string;
  label: string | null;
  state: string;
  matchesProject: boolean;
}

export interface CollabTargetServer {
  serverId: string;
  serverName: string;
  online: boolean;
  lastHeartbeatAt: number | null;
  matchesProject: boolean;
  sessions: CollabTargetSession[];
}

export interface CollabTaskSummary {
  serverId: string;
  serverName: string;
  online: boolean;
  taskId: string;
  projectName: string;
  brainSession: string;
  brainLabel: string;
  title: string;
  status: string;
  round: number;
  checklistTotal: number;
  checklistImplemented: number;
  checklistAudited: number;
  liveSummary: string | null;
  needsAttention: boolean;
  isTerminal: boolean;
  updatedAt: number;
  matchesProject: boolean;
}

export interface CollabDeliverPayload {
  messageId: string;
  correlationId: string;
  replyToMessageId: string | null;
  replyToSession?: string | null;
  fromServerId: string;
  fromServerName: string;
  fromSession: string;
  fromProject: string;
  toServerId: string;
  toSession: string;
  toProject: string;
  body: string;
  createdAt: number;
  expiresAt: number;
}

export interface CollabPendingCursor {
  createdAt: number;
  id: string;
}

export interface CollabDeliverFrame {
  type: typeof COLLAB_WS_MSG.DELIVER;
  message: CollabDeliverPayload;
}

export interface CollabAckFrame {
  type: typeof COLLAB_WS_MSG.ACK;
  messageId: string;
}

export interface CollabPgNotifyPayload {
  originPodId: string;
  ts: number;
  messageId: string;
  toServerId: string;
}

const utf8Encoder = new TextEncoder();

export function collabUtf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/** Extract lowercased final path segment from POSIX or Windows projectDir strings. */
export function extractProjectBasename(projectDir: string | null | undefined): string | null {
  if (typeof projectDir !== 'string') return null;
  const trimmed = projectDir.trim().replace(/[\\/]+$/u, '');
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]+/u).filter(Boolean);
  const last = parts[parts.length - 1];
  return last ? last.toLowerCase() : null;
}

export function normalizeCollabProjectName(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

/** Return normalized project identifiers for a session/task (explicit project_name and dir basename). */
export function resolveSessionProjectKeys(input: {
  projectName?: string | null;
  projectDir?: string | null;
}): string[] {
  const keys = new Set<string>();
  const nameKey = normalizeCollabProjectName(input.projectName);
  if (nameKey) keys.add(nameKey);
  const baseKey = extractProjectBasename(input.projectDir);
  if (baseKey) keys.add(baseKey);
  return [...keys];
}

/** Build normalized project matching keys from caller projectName and checkout projectRoot. */
export function buildCollabCallerProjectKeys(input: {
  projectName?: string | null;
  projectRoot?: string | null;
}): string[] {
  return resolveSessionProjectKeys({ projectName: input.projectName, projectDir: input.projectRoot });
}

/**
 * Determine whether a remote session or task matches one or more project filter values.
 * Matches trimmed lowercased `projectName` OR `basename(projectDir)` against
 * normalized values and their path basenames.
 */
export function doesSessionMatchProject(
  input: { projectName?: string | null; projectDir?: string | null },
  filterProject: string | readonly (string | null | undefined)[] | null | undefined,
): boolean {
  const filters = Array.isArray(filterProject) ? filterProject : [filterProject];
  const candidateKeys = new Set<string>();
  for (const rawFilter of filters) {
    const directFilter = normalizeCollabProjectName(rawFilter);
    if (directFilter) candidateKeys.add(directFilter);
    const baseFilter = extractProjectBasename(rawFilter);
    if (baseFilter) candidateKeys.add(baseFilter);
  }
  if (candidateKeys.size === 0) return false;
  for (const key of resolveSessionProjectKeys(input)) {
    if (candidateKeys.has(key)) return true;
  }
  return false;
}

/**
 * Main/Brain/discoverable sessions eligible as remote collaboration endpoints.
 * Excludes sub-sessions (`deck_sub_*`) and internal unlabelled `wN` workers.
 */
export function isEligibleCollabTargetSession(session: {
  name: string;
  role?: string | null;
  label?: string | null;
}): boolean {
  if (typeof session.name !== 'string' || !session.name.trim()) return false;
  if (session.name.startsWith('deck_sub_')) return false;
  return isDiscoverableInterAgentSession({
    name: session.name,
    role: session.role ?? null,
    label: session.label ?? null,
  });
}

function sanitizeBannerField(value: string | null | undefined, fallback: string, maxChars: number = COLLAB_LIMITS.MAX_ID_CHARS): string {
  const raw = typeof value === 'string' ? value : '';
  const cleaned = raw.replace(/[\r\n\t\u0000-\u001f\u007f]+/gu, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

function sanitizeProtocolArg(value: string | null | undefined, maxChars: number = COLLAB_LIMITS.MAX_ID_CHARS): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\r\n\t\u0000-\u001f\u007f]+/gu, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

/** Build the inbound text dispatched into a target daemon session, preserving provenance & reply hints. */
export function buildCollabInboundMessageText(payload: CollabDeliverPayload): string {
  const safeFromServerName = sanitizeBannerField(payload.fromServerName, payload.fromServerId, COLLAB_LIMITS.MAX_SERVER_CHARS);
  const safeFromServerId = sanitizeProtocolArg(payload.fromServerId, COLLAB_LIMITS.MAX_SERVER_CHARS) ?? 'unknown-server';
  const safeFromSession = sanitizeProtocolArg(payload.fromSession, COLLAB_LIMITS.MAX_SESSION_CHARS) ?? 'unknown-session';
  const safeFromProject = sanitizeBannerField(payload.fromProject, 'unknown-project', COLLAB_LIMITS.MAX_PROJECT_CHARS);
  const safeMessageId = sanitizeProtocolArg(payload.messageId, COLLAB_LIMITS.MAX_ID_CHARS) ?? 'unknown-msg';
  const safeCorrelationId = sanitizeProtocolArg(payload.correlationId, COLLAB_LIMITS.MAX_ID_CHARS) ?? 'unknown-corr';
  const explicitReplySession = sanitizeProtocolArg(payload.replyToSession, COLLAB_LIMITS.MAX_SESSION_CHARS);
  const routableReplySession = explicitReplySession && isEligibleCollabTargetSession({ name: explicitReplySession })
    ? explicitReplySession
    : isEligibleCollabTargetSession({ name: safeFromSession })
      ? safeFromSession
      : null;

  const header = `[From machine: ${safeFromServerName} (${safeFromServerId}) · session: ${safeFromSession} · project: ${safeFromProject} | messageId=${safeMessageId} correlationId=${safeCorrelationId}]`;
  const replyArgs: string[] = [
    `targetServer=${JSON.stringify(safeFromServerId)}`,
    ...(routableReplySession ? [`targetSession=${JSON.stringify(routableReplySession)}`] : []),
    ...(!routableReplySession && payload.fromProject?.trim() ? [`project=${JSON.stringify(safeFromProject)}`] : []),
    `correlationId=${JSON.stringify(safeCorrelationId)}`,
    `replyToMessageId=${JSON.stringify(safeMessageId)}`,
    'message=...',
  ];
  const replyNote = !routableReplySession
    ? ` (originated in sub-session ${safeFromSession}; omit targetSession to auto-route to project Brain or use collab_list_targets if ambiguous)`
    : explicitReplySession && explicitReplySession !== safeFromSession
      ? ` (routed back to parent/Brain session for sub-session ${safeFromSession})`
      : '';
  const replyLine = `Reply via ${COLLAB_MCP_TOOLS.SEND}(${replyArgs.join(', ')})${replyNote}`;
  const cleanBody = neutralizeAgentDelegationEnvelopeMarkers(payload.body)
    .replace(/^(\s*)\[From machine:/gmu, '$1[From machine (quoted):')
    .replace(/<!--(\s*)IMCODES_TASK/giu, '<!--$1[quoted] IMCODES_TASK');
  return `${header}\n${replyLine}\n\n${cleanBody}`;
}
