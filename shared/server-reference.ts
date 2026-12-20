/**
 * Cross-server reference protocol shared by daemon, server, and web.
 *
 * A FULL IM.codes server (daemon host) can be referenced in the composer with a
 * canonical `::(<serverId>)-(<serverName>)` marker (or bare `::(<serverId>)`).
 * The stable `serverId` is the sole routing identity; the trailing display name
 * is render-only metadata. On send, the browser may attach an out-of-band
 * `resolvedServers` hint map (never an authorization input). The daemon resolves
 * referenced servers synchronously into the per-turn agent preamble without
 * altering timeline `displayText` or delaying receipt ack.
 */
import { AGENT_SKILL_REFERENCE_MARKER } from './agent-skill-references.js';
import { COLLAB_LIMITS, COLLAB_MCP_TOOLS } from './cross-server-collab.js';
import {
  CONTROL_BIDI_GLOBAL_RE,
  CONTROL_BIDI_RE,
  MACHINE_MARKER_PREFIX,
  neutralizeUnbalancedParens,
  nfc,
} from './machine-reference.js';
import { sanitizeServerRemarkForRead } from './server-remark.js';

export const SERVER_MARKER_PREFIX = '::(' as const;
export const SERVER_SEND_FIELD = 'resolvedServers' as const;
export const SERVER_REFERENCE_ID_PATTERN = new RegExp(`^[A-Za-z0-9_-]{1,${COLLAB_LIMITS.MAX_SERVER_CHARS}}$`);
export const SERVER_DISPLAY_NAME_MAX = 120;
export const SERVER_RESOLVED_MAX_ENTRIES = 20;

const SERVER_ID_MAX_SCAN_UNITS = COLLAB_LIMITS.MAX_SERVER_CHARS * 4;
const SERVER_NOTE_MAX_SCAN_CHARS = 512;
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const SERVER_REFERENCE_STATUS = Object.freeze({
  ONLINE: 'online',
  OFFLINE: 'offline',
  UNKNOWN: 'unknown',
} as const);
export type ServerReferenceStatus =
  (typeof SERVER_REFERENCE_STATUS)[keyof typeof SERVER_REFERENCE_STATUS];

export interface ServerReferenceItem {
  serverId: string;
  name: string;
  online?: boolean;
  remark?: string | null;
}

export interface ResolvedServerReference {
  name?: string;
  online?: boolean;
  remark?: string | null;
}

/**
 * Out-of-band map carried with `session.send` under `SERVER_SEND_FIELD`.
 * Keys are canonical `serverId` values; values are UI hints only and never
 * grant cross-server authorization.
 */
export type SendServerResolution = Record<string, ResolvedServerReference>;

export interface ExtractedServerReference {
  serverId: string;
  label?: string;
  raw: string;
  start: number;
  end: number;
}

export interface ServerReferenceTextSegment {
  type: 'text' | 'server_ref';
  value: string;
  start: number;
  end: number;
  serverId?: string;
  label?: string;
}

export type ServerReferenceScanResult =
  | { matched: true; end: number; serverId: string; label?: string; nextScanFrom: number }
  | { matched: false; nextScanFrom: number };

function isWhitespaceChar(ch: string): boolean {
  if (ch <= ' ') {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
  }
  return ch.charCodeAt(0) >= 0x80 && /\s/.test(ch);
}

/** True when `raw` is a valid canonical IM.codes `serverId`. */
export function isValidServerReferenceId(raw: unknown): raw is string {
  return typeof raw === 'string' && SERVER_REFERENCE_ID_PATTERN.test(raw);
}

/**
 * Sanitize a mutable server display name for composer markers and hints:
 * NFC-normalizes, replaces control/bidi chars with spaces, trims, and clamps to
 * `SERVER_DISPLAY_NAME_MAX` code points. Returns `undefined` when empty or
 * equal to `serverId` (redundant label).
 */
export function sanitizeServerReferenceDisplayName(
  raw: unknown,
  serverId?: string,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = nfc(raw).replace(CONTROL_BIDI_GLOBAL_RE, ' ').replace(/ {2,}/g, ' ').trim();
  if (!cleaned) return undefined;
  const clamped = [...cleaned].slice(0, SERVER_DISPLAY_NAME_MAX).join('').trim();
  if (!clamped) return undefined;
  if (serverId && clamped === serverId) return undefined;
  return clamped;
}

/** Build the bare `::(<serverId>)` marker. */
export function buildServerMarker(serverId: string): string {
  return `${SERVER_MARKER_PREFIX}${serverId})`;
}

/**
 * Build the human-readable composer marker `::(<serverId>)-(<serverName>)`
 * (or bare `::(<serverId>)` when no distinct display name is available).
 * Protocol-looking runs and unmatched parentheses are normalized to full-width
 * forms so arbitrary display names round-trip as a single reference token.
 */
export function buildServerComposerReference(
  serverId: string,
  serverName?: string | null,
): string {
  const marker = buildServerMarker(serverId);
  const cleaned = sanitizeServerReferenceDisplayName(serverName, serverId);
  if (!cleaned) return marker;
  const safeNote = neutralizeUnbalancedParens(
    cleaned
      .split(SERVER_MARKER_PREFIX).join('：：(')
      .split(MACHINE_MARKER_PREFIX).join('＾＾(')
      .split(';;(').join('；；(')
      .split(AGENT_SKILL_REFERENCE_MARKER).join('＄＄(')
      .split('@@').join('＠＠'),
  );
  return `${marker}-(${safeNote})`;
}

/**
 * Scan one `::(<serverId>)` or `::(<serverId>)-(<serverName>)` token starting
 * at `start` in bounded linear time with balanced-parenthesis note parsing.
 */
export function scanServerReferenceAt(
  text: string,
  start: number,
  extraStopPrefix?: string,
): ServerReferenceScanResult {
  if (!text.startsWith(SERVER_MARKER_PREFIX, start)) {
    return { matched: false, nextScanFrom: Math.min(text.length, start + 1) };
  }
  const idStart = start + SERVER_MARKER_PREFIX.length;
  const idScanEnd = Math.min(text.length, idStart + SERVER_ID_MAX_SCAN_UNITS);
  let closeIdx = -1;
  const extraFirst = extraStopPrefix?.[0];

  for (let i = idStart; i < idScanEnd; i += 1) {
    const ch = text[i]!;
    if (ch === ')') {
      closeIdx = i;
      break;
    }
    if (
      ch === '('
      || isWhitespaceChar(ch)
      || (ch === ':' && text.startsWith(SERVER_MARKER_PREFIX, i))
      || (extraStopPrefix && ch === extraFirst && text.startsWith(extraStopPrefix, i))
    ) {
      return { matched: false, nextScanFrom: i === idStart ? idStart : i };
    }
  }
  if (closeIdx === -1) {
    return { matched: false, nextScanFrom: idStart };
  }
  const rawId = text.slice(idStart, closeIdx);
  if (!isValidServerReferenceId(rawId)) {
    return { matched: false, nextScanFrom: closeIdx + 1 };
  }
  const idEnd = closeIdx + 1;

  if (!text.startsWith('-(', idEnd)) {
    return { matched: true, end: idEnd, serverId: rawId, nextScanFrom: idEnd };
  }

  const noteStart = idEnd + 2;
  const noteEndLimit = Math.min(text.length, noteStart + SERVER_NOTE_MAX_SCAN_CHARS);
  let depth = 1;
  for (let j = noteStart; j < noteEndLimit; j += 1) {
    const ch = text[j]!;
    if (ch === '\n' || ch === '\r') break;
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        const rawNote = text.slice(noteStart, j);
        const trimmed = rawNote.trim();
        if (!trimmed || CONTROL_BIDI_RE.test(trimmed)) {
          return { matched: true, end: idEnd, serverId: rawId, nextScanFrom: idEnd };
        }
        return {
          matched: true,
          end: j + 1,
          serverId: rawId,
          label: nfc(trimmed),
          nextScanFrom: j + 1,
        };
      }
    }
  }
  return { matched: true, end: idEnd, serverId: rawId, nextScanFrom: idEnd };
}

/**
 * Parse an exact `::(<serverId>)` or `::(<serverId>)-(<serverName>)` token
 * (optionally surrounded by whitespace).
 */
export function parseServerReferenceTag(text: string): { serverId: string; label?: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(SERVER_MARKER_PREFIX)) return null;
  const match = scanServerReferenceAt(trimmed, 0);
  if (!match.matched || match.end !== trimmed.length) return null;
  return {
    serverId: match.serverId,
    ...(match.label ? { label: match.label } : {}),
  };
}

/**
 * Split text by `::(<serverId>)` / `::(<serverId>)-(<serverName>)` references
 * in strict O(n) linear time.
 */
export function splitTextByServerReferences(text: string): ServerReferenceTextSegment[] {
  if (!text) return [];
  if (!text.includes(SERVER_MARKER_PREFIX)) {
    return [{ type: 'text', value: text, start: 0, end: text.length }];
  }

  const segments: ServerReferenceTextSegment[] = [];
  let lastEmit = 0;
  let scanFrom = 0;

  while (scanFrom < text.length) {
    const start = text.indexOf(SERVER_MARKER_PREFIX, scanFrom);
    if (start === -1) break;
    const match = scanServerReferenceAt(text, start);
    if (!match.matched) {
      scanFrom = match.nextScanFrom;
      continue;
    }
    if (start > lastEmit) {
      segments.push({ type: 'text', value: text.slice(lastEmit, start), start: lastEmit, end: start });
    }
    segments.push({
      type: 'server_ref',
      value: text.slice(start, match.end),
      start,
      end: match.end,
      serverId: match.serverId,
      ...(match.label ? { label: match.label } : {}),
    });
    lastEmit = match.end;
    scanFrom = match.end;
  }

  if (lastEmit < text.length) {
    segments.push({ type: 'text', value: text.slice(lastEmit), start: lastEmit, end: text.length });
  }
  return segments;
}

/**
 * Extract distinct valid server references in first-occurrence order (capped at
 * `SERVER_RESOLVED_MAX_ENTRIES`). Invalid markers are ignored.
 */
export function extractServerReferences(text: string): ExtractedServerReference[] {
  if (!text || !text.includes(SERVER_MARKER_PREFIX)) return [];
  const seen = new Set<string>();
  const out: ExtractedServerReference[] = [];
  for (const seg of splitTextByServerReferences(text)) {
    if (seg.type !== 'server_ref' || !seg.serverId) continue;
    if (seen.has(seg.serverId)) continue;
    seen.add(seg.serverId);
    out.push({
      serverId: seg.serverId,
      ...(seg.label ? { label: seg.label } : {}),
      raw: seg.value,
      start: seg.start,
      end: seg.end,
    });
    if (out.length >= SERVER_RESOLVED_MAX_ENTRIES) break;
  }
  return out;
}

/**
 * Build the out-of-band `resolvedServers` hint map for `text` against known
 * FULL servers. Pure. Only referenced servers present in `servers` are emitted.
 */
export function buildResolvedServers(
  text: string,
  servers: readonly ServerReferenceItem[],
): SendServerResolution {
  const refs = extractServerReferences(text);
  if (refs.length === 0 || servers.length === 0) return {};

  const byId = new Map<string, ServerReferenceItem>();
  for (const s of servers) {
    if (!isValidServerReferenceId(s.serverId)) continue;
    if (!byId.has(s.serverId)) byId.set(s.serverId, s);
  }

  const out: SendServerResolution = {};
  for (const ref of refs) {
    if (FORBIDDEN_RECORD_KEYS.has(ref.serverId)) continue;
    const match = byId.get(ref.serverId);
    if (!match) continue;
    const name = sanitizeServerReferenceDisplayName(match.name, ref.serverId);
    const remark = sanitizeServerRemarkForRead(match.remark);
    const entry: ResolvedServerReference = {};
    if (name) entry.name = name;
    if (typeof match.online === 'boolean') entry.online = match.online;
    if (remark) entry.remark = remark;
    out[ref.serverId] = entry;
  }
  return out;
}

/**
 * Defensively validate and sanitize an untrusted `resolvedServers` payload
 * received by the daemon. Returns `undefined` when absent or empty.
 */
export function sanitizeResolvedServers(raw: unknown): SendServerResolution | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: SendServerResolution = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= SERVER_RESOLVED_MAX_ENTRIES) break;
    if (FORBIDDEN_RECORD_KEYS.has(key) || !isValidServerReferenceId(key)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const obj = value as Record<string, unknown>;
    const name = sanitizeServerReferenceDisplayName(obj.name, key);
    const remark = sanitizeServerRemarkForRead(obj.remark);
    const entry: ResolvedServerReference = {};
    if (name) entry.name = name;
    if (typeof obj.online === 'boolean') entry.online = obj.online;
    if (remark) entry.remark = remark;
    out[key] = entry;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function sanitizeXmlAttr(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = nfc(raw)
    .replace(CONTROL_BIDI_GLOBAL_RE, ' ')
    .replace(/[<>"\r\n]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return [...cleaned].slice(0, maxChars).join('').trim() || undefined;
}

/**
 * Build the synchronous per-turn `<imcodes-referenced-servers>` preamble for
 * any `::(<serverId>)-(<name>)` / `::(<serverId>)` markers present in `text`.
 *
 * Returns `undefined` when `text` contains no valid server reference markers.
 */
export function buildReferencedServersPreamble(
  text: string,
  resolvedServers?: SendServerResolution | null,
  currentServerId?: string | null,
): string | undefined {
  const refs = extractServerReferences(text);
  if (refs.length === 0) return undefined;

  const selfId = typeof currentServerId === 'string' && currentServerId.trim()
    ? currentServerId.trim()
    : undefined;
  const targetServerTools = `${COLLAB_MCP_TOOLS.SEND}/${COLLAB_MCP_TOOLS.SESSION_HISTORY}`;
  const serverFilterTools = `${COLLAB_MCP_TOOLS.LIST_TARGETS}/${COLLAB_MCP_TOOLS.LIST_TASKS}/${COLLAB_MCP_TOOLS.GET_TASK}`;

  const lines = refs.map((ref) => {
    const hint = resolvedServers && !FORBIDDEN_RECORD_KEYS.has(ref.serverId)
      ? resolvedServers[ref.serverId]
      : undefined;
    const name = sanitizeXmlAttr(hint?.name ?? ref.label, SERVER_DISPLAY_NAME_MAX);
    const remark = sanitizeXmlAttr(sanitizeServerRemarkForRead(hint?.remark), SERVER_DISPLAY_NAME_MAX);
    const status: ServerReferenceStatus = hint?.online === true
      ? SERVER_REFERENCE_STATUS.ONLINE
      : hint?.online === false
        ? SERVER_REFERENCE_STATUS.OFFLINE
        : SERVER_REFERENCE_STATUS.UNKNOWN;
    const isSelf = Boolean(selfId && ref.serverId === selfId);
    const scope = isSelf ? 'self' : 'remote';
    const attrs = [
      `serverId="${ref.serverId}"`,
      ...(name ? [`name="${name}"`] : []),
      `scope="${scope}"`,
      `status="${status}"`,
      ...(remark ? [`remark="${remark}"`] : []),
    ].join(' ');
    const guidance = isSelf
      ? `current local server; use local tools or send_im_message (do not use ${COLLAB_MCP_TOOLS.SEND} to self).`
      : `remote server; use ${targetServerTools} with targetServer="${ref.serverId}" and ${serverFilterTools} with server="${ref.serverId}" (not local shell or send_im_message).`;
    return `- ${attrs}: ${guidance}`;
  });

  return `<imcodes-referenced-servers>\n${lines.join('\n')}\n</imcodes-referenced-servers>`;
}
