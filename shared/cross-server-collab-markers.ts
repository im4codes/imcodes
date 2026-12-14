/**
 * Client-side and origin-classification parser for cross-server collaboration
 * inbound envelopes produced by `buildCollabInboundMessageText` in
 * `shared/cross-server-collab.ts`.
 *
 * The parser is strictly anchored to the exact two-line header/reply banner at
 * byte 0 of the message, requires intact reply arguments (`targetServer`,
 * `correlationId`, `replyToMessageId`, `message=...`), and validates parity
 * between header identifiers and JSON-encoded reply parameters so truncated,
 * mismatched, or quoted envelopes are never misclassified as collab cards.
 * The wire text delivered to AI agents stays completely unchanged.
 */
import {
  COLLAB_LIMITS,
  COLLAB_MCP_TOOLS,
  sanitizeCollabBannerField,
} from './cross-server-collab.js';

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
}

const HEADER_PREFIX = '[From machine: ';
const HEADER_META_SEP = ' | messageId=';
const HEADER_CORR_SEP = ' correlationId=';
const HEADER_SESSION_SEP = ' · session: ';
const HEADER_PROJECT_SEP = ' · project: ';
const REPLY_PREFIX = `Reply via ${COLLAB_MCP_TOOLS.SEND}(`;

function parseHeaderLine(line: string): {
  fromServerName: string;
  fromServerId: string;
  fromSession: string;
  fromProject: string;
  messageId: string;
  correlationId: string;
} | null {
  if (!line.startsWith(HEADER_PREFIX) || !line.endsWith(']')) return null;
  const inner = line.slice(HEADER_PREFIX.length, -1);

  const metaIdx = inner.lastIndexOf(HEADER_META_SEP);
  if (metaIdx <= 0) return null;
  const identityPart = inner.slice(0, metaIdx);
  const metaPart = inner.slice(metaIdx + HEADER_META_SEP.length);

  const corrIdx = metaPart.indexOf(HEADER_CORR_SEP);
  if (corrIdx <= 0) return null;
  const messageId = metaPart.slice(0, corrIdx).trim();
  const correlationId = metaPart.slice(corrIdx + HEADER_CORR_SEP.length).trim();
  if (!messageId || !correlationId) return null;

  const projectIdx = identityPart.lastIndexOf(HEADER_PROJECT_SEP);
  if (projectIdx <= 0) return null;
  const beforeProject = identityPart.slice(0, projectIdx);
  const fromProject = identityPart.slice(projectIdx + HEADER_PROJECT_SEP.length).trim();
  if (!fromProject) return null;

  const sessionIdx = beforeProject.lastIndexOf(HEADER_SESSION_SEP);
  if (sessionIdx <= 0) return null;
  const machinePart = beforeProject.slice(0, sessionIdx);
  const fromSession = beforeProject.slice(sessionIdx + HEADER_SESSION_SEP.length).trim();
  if (!fromSession) return null;

  // Match the trailing ` (<serverId>)` cleanly even when `fromServerName` contains parentheses.
  if (!machinePart.endsWith(')')) return null;
  const idOpenIdx = machinePart.lastIndexOf(' (');
  if (idOpenIdx <= 0) return null;
  const fromServerName = machinePart.slice(0, idOpenIdx).trim();
  const fromServerId = machinePart.slice(idOpenIdx + 2, -1).trim();
  if (!fromServerName || !fromServerId || /[()]/u.test(fromServerId)) return null;

  return {
    fromServerName,
    fromServerId,
    fromSession,
    fromProject,
    messageId,
    correlationId,
  };
}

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
    while (i < len && (argsStr[i] === ' ' || argsStr[i] === ',')) i += 1;
    if (i >= len) break;

    const eqIdx = argsStr.indexOf('=', i);
    if (eqIdx <= i) return null;
    const key = argsStr.slice(i, eqIdx).trim();
    if (!key) return null;
    i = eqIdx + 1;

    if (argsStr[i] === '"') {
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
    } else {
      let commaIdx = argsStr.indexOf(',', i);
      if (commaIdx === -1) commaIdx = len;
      parsed[key] = argsStr.slice(i, commaIdx).trim();
      i = commaIdx;
    }
    count += 1;
  }

  return count > 0 ? parsed : null;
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

/** Parse a cross-machine inbound collab envelope, or return null if text is not one. */
export function parseCollabInboundMessage(text: string): ParsedCollabInboundMessage | null {
  if (typeof text !== 'string' || !text.startsWith(HEADER_PREFIX)) return null;

  const firstBreak = text.indexOf('\n');
  if (firstBreak <= 0) return null;
  const headerLine = text[firstBreak - 1] === '\r'
    ? text.slice(0, firstBreak - 1)
    : text.slice(0, firstBreak);

  const header = parseHeaderLine(headerLine);
  if (!header) return null;

  const afterFirst = firstBreak + 1;
  const secondBreak = text.indexOf('\n', afterFirst);
  if (secondBreak <= afterFirst) return null;
  const replyLine = text[secondBreak - 1] === '\r'
    ? text.slice(afterFirst, secondBreak - 1)
    : text.slice(afterFirst, secondBreak);

  const reply = parseReplyLine(replyLine);
  if (!reply) return null;

  // Verify parity between the sanitized Line 1 banner and exact JSON-escaped Line 2 parameters
  // (e.g., tabs in correlationId become spaces in Line 1 while staying exact in Line 2 JSON).
  if (sanitizeCollabBannerField(reply.replyTargetServer, 'unknown-server', COLLAB_LIMITS.MAX_SERVER_CHARS) !== header.fromServerId) {
    return null;
  }
  if (sanitizeCollabBannerField(reply.replyToMessageId, 'unknown-msg', COLLAB_LIMITS.MAX_ID_CHARS) !== header.messageId) {
    return null;
  }
  if (sanitizeCollabBannerField(reply.replyCorrelationId, 'unknown-corr', COLLAB_LIMITS.MAX_ID_CHARS) !== header.correlationId) {
    return null;
  }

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

/** Resolve the best remote target (`serverId`, `sessionName`, `project`) for jumping to the peer conversation. */
export function resolveCollabJumpTarget(parsed: ParsedCollabInboundMessage): CollabJumpTarget {
  const serverId = (parsed.replyTargetServer ?? parsed.fromServerId).trim();
  const rawFromSession = parsed.fromSession.trim();
  const rawReplySession = parsed.replyTargetSession?.trim() ?? '';
  const sessionName = /^deck_/u.test(rawFromSession)
    ? rawFromSession
    : rawReplySession
      ? rawReplySession
      : rawFromSession && rawFromSession !== 'unknown-session'
        ? rawFromSession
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
