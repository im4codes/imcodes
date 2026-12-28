/**
 * Client-side and origin-classification parser for cross-server collaboration
 * inbound envelopes produced by `buildCollabInboundMessageText` in
 * `shared/cross-server-collab.ts`.
 *
 * Parsing starts with the strictly structured Line 2 JSON-encoded reply call
 * (`Reply via collab_send(...)`) and anchors Line 1 (`[From machine: ...]`)
 * against the sanitized Line 2 identifiers so separators inside valid project
 * names (` · project: `) or correlation IDs (` | messageId=`) never split
 * fields ambiguously, while truncated, unquoted, or mismatched envelopes are
 * rejected fail-closed. The wire text delivered to AI agents stays unchanged.
 */
import {
  COLLAB_LIMITS,
  COLLAB_MCP_TOOLS,
  sanitizeCollabBannerField,
} from './cross-server-collab.js';
import { isValidImcodesSessionName } from './session-scope.js';

export interface ParsedCollabInboundMessage {
  fromServerName: string;
  fromServerId: string;
  fromSession: string;
  fromProject: string;
  messageId: string;
  correlationId: string;
  replyTargetServer?: string;
  replyTargetSession?: string;
  replyProject?: string;
  replyNote?: string;
  /** Exact matched two-line envelope (`header\nreplyLine`). */
  rawEnvelope: string;
  /** Message body following the envelope blank-line separator (`\n\n`). */
  body: string;
}

export interface CollabJumpTarget {
  serverId: string;
  serverName?: string | null;
  sessionName?: string | null;
  project?: string | null;
  /** When true, known-but-offline servers emit the unavailable notification instead of navigating. */
  requireOnline?: boolean;
}

const HEADER_PREFIX = '[From machine: ';
const HEADER_META_SEP = ' | messageId=';
const HEADER_CORR_SEP = ' correlationId=';
const HEADER_SESSION_SEP = ' · session: ';
const HEADER_PROJECT_SEP = ' · project: ';
const REPLY_PREFIX = `Reply via ${COLLAB_MCP_TOOLS.SEND}(`;
const ALLOWED_REPLY_KEYS = new Set([
  'targetServer',
  'targetSession',
  'project',
  'correlationId',
  'replyToMessageId',
  'message',
]);

function findReplyArgsEnd(replyLine: string, startIdx: number): number {
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < replyLine.length; i += 1) {
    const ch = replyLine[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === ')') return i;
  }
  return -1;
}

function parseReplyArgs(argsStr: string): Record<string, string> | null {
  const parsed: Record<string, string> = {};
  let i = 0;
  let count = 0;
  const len = argsStr.length;

  while (i < len) {
    if (count > 0) {
      if (!argsStr.startsWith(', ', i)) return null;
      i += 2;
      if (i >= len) return null;
    }

    const eqIdx = argsStr.indexOf('=', i);
    if (eqIdx <= i) return null;
    const key = argsStr.slice(i, eqIdx);
    if (!ALLOWED_REPLY_KEYS.has(key) || key in parsed) return null;
    i = eqIdx + 1;

    if (key === 'message') {
      if (argsStr.slice(i) !== '...') return null;
      parsed[key] = '...';
      i = len;
      count += 1;
      break;
    }

    // All non-sentinel parameters in `buildCollabInboundMessageText` MUST be JSON strings.
    if (argsStr[i] !== '"') return null;
    let endQuote = i + 1;
    let escaped = false;
    while (endQuote < len) {
      const ch = argsStr[endQuote]!;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') break;
      endQuote += 1;
    }
    if (endQuote >= len) return null;

    const rawJson = argsStr.slice(i, endQuote + 1);
    try {
      const val = JSON.parse(rawJson);
      if (typeof val !== 'string') return null;
      parsed[key] = val;
    } catch {
      return null;
    }
    i = endQuote + 1;
    count += 1;
  }

  return count > 0 && i === len ? parsed : null;
}

function parseReplyLine(line: string): {
  replyTargetServer: string;
  replyTargetSession?: string;
  replyProject?: string;
  replyCorrelationId: string;
  replyToMessageId: string;
  replyNote?: string;
} | null {
  if (!line.startsWith(REPLY_PREFIX)) return null;
  const closeIdx = findReplyArgsEnd(line, REPLY_PREFIX.length);
  if (closeIdx < 0) return null;

  const argsStr = line.slice(REPLY_PREFIX.length, closeIdx);
  const args = parseReplyArgs(argsStr);
  if (!args) return null;

  const replyTargetServer = args.targetServer;
  const replyCorrelationId = args.correlationId;
  const replyToMessageId = args.replyToMessageId;
  if (
    typeof replyTargetServer !== 'string' || !replyTargetServer.trim()
    || typeof replyCorrelationId !== 'string' || !replyCorrelationId.trim()
    || typeof replyToMessageId !== 'string' || !replyToMessageId.trim()
    || args.message !== '...'
  ) {
    return null;
  }
  if (args.targetSession !== undefined && args.project !== undefined) {
    return null;
  }

  const trailingRaw = line.slice(closeIdx + 1).trim();
  if (trailingRaw && !(trailingRaw.startsWith('(') && trailingRaw.endsWith(')'))) {
    return null;
  }
  const replyNote = trailingRaw
    ? trailingRaw.slice(1, -1).trim()
    : undefined;

  return {
    replyTargetServer,
    ...(typeof args.targetSession === 'string' && args.targetSession ? { replyTargetSession: args.targetSession } : {}),
    ...(typeof args.project === 'string' && args.project ? { replyProject: args.project } : {}),
    replyCorrelationId,
    replyToMessageId,
    ...(replyNote ? { replyNote } : {}),
  };
}

function parseHeaderLine(
  line: string,
  expected: { serverId: string; messageId: string; correlationId: string; replyProject?: string },
): {
  fromServerName: string;
  fromServerId: string;
  fromSession: string;
  fromProject: string;
} | null {
  if (!line.startsWith(HEADER_PREFIX)) return null;
  const expectedMetaSuffix = `${HEADER_META_SEP}${expected.messageId}${HEADER_CORR_SEP}${expected.correlationId}]`;
  if (!line.endsWith(expectedMetaSuffix) || line.length <= HEADER_PREFIX.length + expectedMetaSuffix.length) {
    return null;
  }

  const identityPart = line.slice(HEADER_PREFIX.length, line.length - expectedMetaSuffix.length);
  const serverAnchor = ` (${expected.serverId})${HEADER_SESSION_SEP}`;
  const anchorIdx = identityPart.indexOf(serverAnchor);
  if (anchorIdx <= 0) return null;

  const fromServerName = identityPart.slice(0, anchorIdx).trim();
  if (!fromServerName) return null;

  const sessionAndProject = identityPart.slice(anchorIdx + serverAnchor.length);
  const projectSepIdx = sessionAndProject.indexOf(HEADER_PROJECT_SEP);
  if (projectSepIdx <= 0) return null;

  const fromSession = sessionAndProject.slice(0, projectSepIdx).trim();
  const fromProject = sessionAndProject.slice(projectSepIdx + HEADER_PROJECT_SEP.length).trim();
  if (!fromSession || !fromProject) return null;

  if (expected.replyProject !== undefined) {
    const safeReplyProject = sanitizeCollabBannerField(
      expected.replyProject,
      'unknown-project',
      COLLAB_LIMITS.MAX_PROJECT_CHARS,
    );
    if (safeReplyProject !== fromProject) return null;
  }

  return {
    fromServerName,
    fromServerId: expected.serverId,
    fromSession,
    fromProject,
  };
}

/** Parse a cross-machine inbound collab envelope, or return null if text is not one. */
export function parseCollabInboundMessage(text: string): ParsedCollabInboundMessage | null {
  if (typeof text !== 'string' || !text.startsWith(HEADER_PREFIX)) return null;

  const firstBreak = text.indexOf('\n');
  if (firstBreak <= 0) return null;
  const headerLine = text[firstBreak - 1] === '\r'
    ? text.slice(0, firstBreak - 1)
    : text.slice(0, firstBreak);

  const afterFirst = firstBreak + 1;
  const secondBreak = text.indexOf('\n', afterFirst);
  if (secondBreak <= afterFirst) return null;
  const replyLine = text[secondBreak - 1] === '\r'
    ? text.slice(afterFirst, secondBreak - 1)
    : text.slice(afterFirst, secondBreak);

  // Parse Line 2 first so its JSON-encoded IDs strictly anchor Line 1 delimiter scanning.
  const reply = parseReplyLine(replyLine);
  if (!reply) return null;

  const expectedServerId = sanitizeCollabBannerField(reply.replyTargetServer, 'unknown-server', COLLAB_LIMITS.MAX_SERVER_CHARS);
  const expectedMessageId = sanitizeCollabBannerField(reply.replyToMessageId, 'unknown-msg', COLLAB_LIMITS.MAX_ID_CHARS);
  const expectedCorrelationId = sanitizeCollabBannerField(reply.replyCorrelationId, 'unknown-corr', COLLAB_LIMITS.MAX_ID_CHARS);

  const header = parseHeaderLine(headerLine, {
    serverId: expectedServerId,
    messageId: expectedMessageId,
    correlationId: expectedCorrelationId,
    replyProject: reply.replyProject,
  });
  if (!header) return null;

  // Require the blank-line envelope separator (`\n\n` or `\r\n\r\n`) right after Line 2.
  let bodyStart = -1;
  if (text.startsWith('\r\n', secondBreak + 1)) {
    bodyStart = secondBreak + 3;
  } else if (text[secondBreak + 1] === '\n') {
    bodyStart = secondBreak + 2;
  } else {
    return null;
  }

  return {
    fromServerName: header.fromServerName,
    // Prefer exact JSON-escaped protocol IDs from Line 2 over the sanitized Line 1 summary.
    fromServerId: reply.replyTargetServer,
    fromSession: header.fromSession,
    fromProject: header.fromProject,
    messageId: reply.replyToMessageId,
    correlationId: reply.replyCorrelationId,
    replyTargetServer: reply.replyTargetServer,
    ...(reply.replyTargetSession ? { replyTargetSession: reply.replyTargetSession } : {}),
    ...(reply.replyProject ? { replyProject: reply.replyProject } : {}),
    ...(reply.replyNote ? { replyNote: reply.replyNote } : {}),
    rawEnvelope: `${headerLine}\n${replyLine}`,
    body: text.slice(bodyStart),
  };
}

/** Resolve the best valid IM.codes target (`serverId`, `sessionName`, `project`) for jumping to the peer conversation. */
export function resolveCollabJumpTarget(parsed: ParsedCollabInboundMessage): CollabJumpTarget {
  const serverId = (parsed.replyTargetServer ?? parsed.fromServerId).trim();
  const rawFromSession = parsed.fromSession.trim();
  const rawReplySession = parsed.replyTargetSession?.trim() ?? '';
  const sessionName = isValidImcodesSessionName(rawFromSession)
    ? rawFromSession
    : isValidImcodesSessionName(rawReplySession)
      ? rawReplySession
      : null;
  const project = parsed.fromProject && parsed.fromProject !== 'unknown-project'
    ? parsed.fromProject
    : (parsed.replyProject ?? null);

  return {
    serverId,
    serverName: parsed.fromServerName,
    sessionName,
    project,
  };
}
