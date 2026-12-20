import {
  classifyMachineControlMode,
  MACHINE_COMPOSER_MODE_TAG,
  MACHINE_CONTROL_MODE,
  type MachineControlMode,
} from './controlled-node-capabilities.js';
import { isControlledNodeId, type ControlledNodeId } from './controlled-node-identity.js';
import {
  REMOTE_DESKTOP_CITATION_PREFIX,
  matchRemoteDesktopCitationAt,
  splitTextByRemoteDesktopCitations,
  type RemoteDesktopTextSegment,
} from './remote-desktop-reference.js';

// Machine quick-reference protocol shared by daemon, server, and web.
//
// A controlled machine is referenced in the composer with a `^^(name)` marker.
// New markers carry the server-minted canonical nodeId. Historical noncanonical
// `ref_name` slugs remain owner-scoped compatibility aliases only; hostname/OS
// never determine canonical identity and are render-only display inputs.

/**
 * Valid `ref_name` grammar: letters/digits/`._-`, NFC, 1..40 code points. Mirrors
 * the alias name allowlist (whitespace, control/bidi, and marker/URL-dangerous
 * characters `;():#/%` are excluded by omission) but allows a slightly longer key
 * so a sanitized hostname plus a short `serverId` suffix fits.
 */
export const MACHINE_REF_NAME_MAX = 40;
const MACHINE_NAME_FRAGMENT = `[\\p{L}\\p{N}._-]{1,${MACHINE_REF_NAME_MAX}}`;
export const MACHINE_NAME_PATTERN = new RegExp(`^${MACHINE_NAME_FRAGMENT}$`, 'u');
/** Action-tool targets accept a canonical nodeId or deprecated alias, bare or marked. */
export const MACHINE_TARGET_MAX = MACHINE_REF_NAME_MAX + 4;
export const MACHINE_TARGET_PATTERN = new RegExp(
  `^(?:${MACHINE_NAME_FRAGMENT}|\\^\\^\\(${MACHINE_NAME_FRAGMENT}\\))$`,
  'u',
);
const MACHINE_TARGET_MARKER_PATTERN = new RegExp(`^\\^\\^\\((${MACHINE_NAME_FRAGMENT})\\)$`, 'u');
export const MACHINE_DISPLAY_NAME_MAX = 120;
/** Bounded render fallback for endpoints that have no public node identity. */
export const MACHINE_IDENTITY_UNAVAILABLE = '—';

/** Stable aliases for Computer Use on the FULL daemon host itself. */
export const LOCAL_COMPUTER_USE_TARGETS = ['local', 'localhost', 'self', 'this'] as const;

export function isLocalComputerUseAlias(value: unknown): boolean {
  return typeof value === 'string'
    && (LOCAL_COMPUTER_USE_TARGETS as readonly string[]).includes(value.trim().toLowerCase());
}

/** Owner-scoped controllable-machine list endpoint (DB-backed presence, F1). */
export const MACHINE_API_PATH = '/api/machines';

/**
 * Owner-only: declare which daemon a controlled node shares a computer with
 * (`?serverId=<node>`, body `{ hostServerId: string | null }`). Mounted under
 * MACHINE_API_PATH. That daemon's remote-desktop button then opens this node.
 */
export const MACHINE_HOST_LINK_ROUTE = '/host-link';

/** Refusals of a host link, shared by enrollment and MACHINE_HOST_LINK_ROUTE. */
export const MACHINE_HOST_LINK_ERROR = {
  /** Not a live daemon owned by the caller. */
  INVALID_HOST_SERVER: 'invalid_host_server',
  /** Both endpoints already belong to different remote-desktop host identities. */
  HOST_CONFLICT: 'host_conflict',
} as const;

/** Reason codes for machine reference resolution + exec targeting. */
export const MACHINE_REASONS = {
  INVALID_NAME: 'machine_invalid_name',
  INVALID_DISPLAY_NAME: 'machine_invalid_display_name',
  MACHINE_NOT_FOUND: 'machine_not_found',
  MACHINE_AMBIGUOUS: 'machine_ambiguous',
  MACHINE_OFFLINE: 'machine_offline',
} as const;
export type MachineReason = (typeof MACHINE_REASONS)[keyof typeof MACHINE_REASONS];

/** NFC-normalize (safe on runtimes without full ICU — `normalize` is core JS). */
export function nfc(input: string): string {
  return input.normalize('NFC');
}

/** True when `raw` is a valid machine `ref_name` (post-NFC). */
export function isValidMachineName(raw: string): boolean {
  return MACHINE_NAME_PATTERN.test(nfc(raw));
}

/**
 * Normalize an action-tool target to its bare canonical nodeId or legacy alias.
 *
 * This deliberately accepts only a complete marker, never a marker embedded in
 * surrounding text. List/output contracts use canonical nodeIds as primary.
 */
export function normalizeMachineTarget(raw: string): string | null {
  const normalized = nfc(raw);
  if (isValidMachineName(normalized)) return normalized;
  const marker = MACHINE_TARGET_MARKER_PATTERN.exec(normalized);
  return marker && isValidMachineName(marker[1]) ? nfc(marker[1]) : null;
}

/** True when an action-tool target is a bare identity or a complete marker. */
export function isValidMachineTarget(raw: string): boolean {
  return normalizeMachineTarget(raw) !== null;
}

export type MachineTargetIdentity =
  | { kind: 'node_id'; value: ControlledNodeId }
  | { kind: 'legacy_ref_name'; value: string };

/** Canonical grammar wins; a canonical target is never retried as a legacy alias. */
export function classifyMachineTarget(raw: string): MachineTargetIdentity | null {
  const value = normalizeMachineTarget(raw);
  if (value === null) return null;
  return isControlledNodeId(value)
    ? { kind: 'node_id', value }
    : { kind: 'legacy_ref_name', value };
}

/** Build the reference marker a composer surface inserts (marker only, never a value). */
export function buildMachineMarker(name: string): string {
  return `^^(${name})`;
}

export function neutralizeUnbalancedParens(input: string): string {
  if (!input.includes('(') && !input.includes(')')) return input;
  const openStack: number[] = [];
  const replaceFullwidth = new Set<number>();
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === '(') {
      openStack.push(i);
    } else if (ch === ')') {
      if (openStack.length > 0) {
        openStack.pop();
      } else {
        replaceFullwidth.add(i);
      }
    }
  }
  for (const idx of openStack) {
    replaceFullwidth.add(idx);
  }
  if (replaceFullwidth.size === 0) return input;
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    if (replaceFullwidth.has(i)) {
      out += input[i] === '(' ? '\uFF08' : '\uFF09';
    } else {
      out += input[i];
    }
  }
  return out;
}

export interface MachineComposerReferenceOptions {
  capabilities?: readonly unknown[] | null;
  controlMode?: MachineControlMode | null;
}

function resolveComposerModeTag(options?: MachineComposerReferenceOptions): string | null {
  if (!options) return null;
  const mode = options.controlMode ?? classifyMachineControlMode(options.capabilities);
  if (mode === MACHINE_CONTROL_MODE.AIKVM) return MACHINE_COMPOSER_MODE_TAG.AIKVM;
  if (mode === MACHINE_CONTROL_MODE.REMOTE_DESKTOP) return MACHINE_COMPOSER_MODE_TAG.REMOTE_DESKTOP;
  return null;
}

function appendComposerModeTagIfMissing(note: string, tag: string): string {
  if (!note) return tag;
  if (note.toLowerCase().includes(tag.toLowerCase())) return note;
  return `${note} ${tag}`;
}

/**
 * Build the human-readable reference inserted by machine pickers.
 *
 * The stable marker remains the only routing identity. The mutable display name
 * is an explanatory suffix so two opaque refs are easy to distinguish in the
 * composer and timeline. Protocol-looking runs and unmatched parentheses in the
 * display name are normalized to full-width forms so any owner-allowed display
 * name round-trips as a single reference token without forging extra markers.
 */
export function buildMachineComposerReference(
  name: string,
  displayName?: string,
  options?: MachineComposerReferenceOptions,
): string {
  const marker = buildMachineMarker(name);
  const modeTag = resolveComposerModeTag(options);
  if (displayName == null) {
    return modeTag ? `${marker}-(${modeTag})` : marker;
  }
  const normalized = normalizeMachineDisplayName(displayName);
  if (!normalized) {
    return modeTag ? `${marker}-(${modeTag})` : marker;
  }
  const safeNote = neutralizeUnbalancedParens(
    normalized
      .split('^^(').join('＾＾(')
      .split(';;(').join('；；(')
      .split('@@').join('＠＠'),
  );
  const finalNote = modeTag ? appendComposerModeTagIfMissing(safeNote, modeTag) : safeNote;
  return `${marker}-(${finalNote})`;
}

/**
 * Format a composer reference from raw UI/citation metadata: strips control and
 * bidi characters, clamps to `MACHINE_DISPLAY_NAME_MAX`, omits redundant labels
 * equal to `targetId`, and preserves round-trippable balanced parentheses.
 */
export function formatMachineComposerReference(
  targetId: string,
  rawDisplayName?: string | null,
  options?: MachineComposerReferenceOptions,
): string {
  if (typeof rawDisplayName !== 'string') return buildMachineComposerReference(targetId, undefined, options);
  const cleaned = nfc(rawDisplayName).replace(CONTROL_BIDI_GLOBAL_RE, ' ').trim();
  if (!cleaned || cleaned === targetId) return buildMachineComposerReference(targetId, undefined, options);
  const clamped = [...cleaned].slice(0, MACHINE_DISPLAY_NAME_MAX).join('').trim();
  if (!clamped || clamped === targetId) return buildMachineComposerReference(targetId, undefined, options);
  return buildMachineComposerReference(targetId, clamped, options);
}

/**
 * Single-pass marker regex: `^^(` then any run without parens, then the first `)`.
 * `[^()]*` structurally rejects an inner `(`, so `^^(na(me)` is not a marker.
 */
export const MACHINE_MARKER_REGEX = /\^\^\(([^()]*)\)/g;
export const MACHINE_MARKER_PREFIX = '^^(' as const;
const MACHINE_ID_MAX_SCAN_UNITS = MACHINE_REF_NAME_MAX * 4;
const MACHINE_NOTE_MAX_SCAN_CHARS = 512;

export type MachineReferenceScanResult =
  | { matched: true; end: number; targetId: string; name?: string }
  | { matched: false; nextScanFrom: number };

function isWhitespaceChar(ch: string): boolean {
  if (ch <= ' ') {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
  }
  return ch.charCodeAt(0) >= 0x80 && /\s/.test(ch);
}

export function scanMachineReferenceAt(
  text: string,
  start: number,
  extraStopPrefix?: string,
): MachineReferenceScanResult {
  const idStart = start + MACHINE_MARKER_PREFIX.length;
  const idScanEnd = Math.min(text.length, idStart + MACHINE_ID_MAX_SCAN_UNITS);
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
      || (ch === '^' && text.startsWith(MACHINE_MARKER_PREFIX, i))
      || (extraStopPrefix && ch === extraFirst && text.startsWith(extraStopPrefix, i))
    ) {
      return { matched: false, nextScanFrom: i === idStart ? idStart : i };
    }
  }
  if (closeIdx === -1) {
    return { matched: false, nextScanFrom: idStart };
  }
  const rawId = text.slice(idStart, closeIdx);
  if (!isValidMachineName(rawId)) {
    return { matched: false, nextScanFrom: closeIdx + 1 };
  }
  const targetId = nfc(rawId);
  const idEnd = closeIdx + 1;

  if (!text.startsWith('-(', idEnd)) {
    return { matched: true, end: idEnd, targetId };
  }

  const noteStart = idEnd + 2;
  const noteEndLimit = Math.min(text.length, noteStart + MACHINE_NOTE_MAX_SCAN_CHARS);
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
          return { matched: true, end: idEnd, targetId };
        }
        return { matched: true, end: j + 1, targetId, name: nfc(trimmed) };
      }
    }
  }
  return { matched: true, end: idEnd, targetId };
}

/**
 * Parse an exact `^^(<id>)` or `^^(<id>)-(<name>)` composer reference token
 * (optionally surrounded by whitespace), supporting balanced parentheses inside `<name>`.
 */
export function parseMachineReferenceTag(text: string): { targetId: string; name?: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(MACHINE_MARKER_PREFIX)) return null;
  const match = scanMachineReferenceAt(trimmed, 0);
  if (!match.matched || match.end !== trimmed.length) return null;
  return {
    targetId: match.targetId,
    ...(match.name ? { name: match.name } : {}),
  };
}

/**
 * Split text by `^^(<id>)` / `^^(<id>)-(<name>)` composer references in strict O(n)
 * linear time with balanced-parenthesis note parsing.
 */
export function splitTextByMachineReferences(text: string): RemoteDesktopTextSegment[] {
  if (!text) return [];
  if (!text.includes(MACHINE_MARKER_PREFIX)) {
    return [{ type: 'text', value: text, start: 0, end: text.length }];
  }

  const segments: RemoteDesktopTextSegment[] = [];
  let lastEmit = 0;
  let scanFrom = 0;

  while (scanFrom < text.length) {
    const start = text.indexOf(MACHINE_MARKER_PREFIX, scanFrom);
    if (start === -1) break;
    const match = scanMachineReferenceAt(text, start);
    if (!match.matched) {
      scanFrom = match.nextScanFrom;
      continue;
    }
    if (start > lastEmit) {
      segments.push({ type: 'text', value: text.slice(lastEmit, start), start: lastEmit, end: start });
    }
    segments.push({
      type: 'remote_desktop',
      value: text.slice(start, match.end),
      start,
      end: match.end,
      targetId: match.targetId,
      ...(match.name ? { label: match.name } : {}),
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
 * Single-pass O(n) splitter recognizing both `[RemoteDesktop: <name> | id=<id>]`
 * agent citations and `^^(<id>)-(<name>)` / `^^(<id>)` composer references.
 */
export function splitTextByRemoteDesktopAndMachineReferences(text: string): RemoteDesktopTextSegment[] {
  if (!text) return [];
  const hasRd = text.includes(REMOTE_DESKTOP_CITATION_PREFIX);
  const hasMachine = text.includes(MACHINE_MARKER_PREFIX);
  if (!hasRd && !hasMachine) {
    return [{ type: 'text', value: text, start: 0, end: text.length }];
  }
  if (hasRd && !hasMachine) return splitTextByRemoteDesktopCitations(text);
  if (hasMachine && !hasRd) return splitTextByMachineReferences(text);

  const segments: RemoteDesktopTextSegment[] = [];
  let lastEmit = 0;
  let scanFrom = 0;
  let nextRd = text.indexOf(REMOTE_DESKTOP_CITATION_PREFIX, 0);
  let nextMachine = text.indexOf(MACHINE_MARKER_PREFIX, 0);

  while (nextRd !== -1 || nextMachine !== -1) {
    if (nextRd !== -1 && nextRd < scanFrom) {
      nextRd = text.indexOf(REMOTE_DESKTOP_CITATION_PREFIX, scanFrom);
      continue;
    }
    if (nextMachine !== -1 && nextMachine < scanFrom) {
      nextMachine = text.indexOf(MACHINE_MARKER_PREFIX, scanFrom);
      continue;
    }

    if (nextRd !== -1 && (nextMachine === -1 || nextRd < nextMachine)) {
      const idxRd = nextRd;
      const match = matchRemoteDesktopCitationAt(text, idxRd, MACHINE_MARKER_PREFIX);
      if (!match.matched) {
        scanFrom = match.nextScanFrom;
        continue;
      }
      if (idxRd > lastEmit) {
        segments.push({ type: 'text', value: text.slice(lastEmit, idxRd), start: lastEmit, end: idxRd });
      }
      segments.push({
        type: 'remote_desktop',
        value: text.slice(idxRd, match.end),
        start: idxRd,
        end: match.end,
        targetId: match.targetId,
        label: match.name,
      });
      lastEmit = match.end;
      scanFrom = match.end;
    } else {
      const idxMachine = nextMachine;
      const match = scanMachineReferenceAt(text, idxMachine, REMOTE_DESKTOP_CITATION_PREFIX);
      if (!match.matched) {
        scanFrom = match.nextScanFrom;
        continue;
      }
      if (idxMachine > lastEmit) {
        segments.push({ type: 'text', value: text.slice(lastEmit, idxMachine), start: lastEmit, end: idxMachine });
      }
      segments.push({
        type: 'remote_desktop',
        value: text.slice(idxMachine, match.end),
        start: idxMachine,
        end: match.end,
        targetId: match.targetId,
        ...(match.name ? { label: match.name } : {}),
      });
      lastEmit = match.end;
      scanFrom = match.end;
    }
  }

  if (lastEmit < text.length) {
    segments.push({ type: 'text', value: text.slice(lastEmit), start: lastEmit, end: text.length });
  }
  return segments;
}

/**
 * Convert `[RemoteDesktop: <name> | id=<id>]` citations in pasted/imported text
 * into canonical composer `^^(<id>)-(<name>)` references (or `^^(<id>)` when nameless).
 */
export function convertRemoteDesktopCitationsToComposerReferences(text: string): string {
  if (!text || !text.includes(REMOTE_DESKTOP_CITATION_PREFIX)) return text;
  let out = '';
  for (const seg of splitTextByRemoteDesktopCitations(text)) {
    if (seg.type === 'remote_desktop' && seg.targetId && isValidMachineName(seg.targetId)) {
      const targetId = nfc(seg.targetId);
      out += formatMachineComposerReference(targetId, seg.label);
    } else {
      out += seg.value;
    }
  }
  return out;
}

/**
 * Extract distinct valid machine identities referenced by `^^(name)` markers
 * or `[RemoteDesktop: <name> | id=<id>]` citations, in first-occurrence order.
 * Invalid markers (spaces, inner `(`, empty, too long, disallowed chars) are
 * ignored and left literal.
 */
export function parseMachineMarkers(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const seg of splitTextByRemoteDesktopAndMachineReferences(text)) {
    if (seg.type !== 'remote_desktop' || !seg.targetId) continue;
    if (!isValidMachineName(seg.targetId)) continue;
    const name = nfc(seg.targetId);
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** A machine as referenced in the composer resolution list. */
export interface MachineRef {
  serverId: string;
  /** Primary public identity. Optional only for rolling-compatibility fixtures. */
  nodeId?: string;
  /** Deprecated compatibility alias; never consulted for canonical-ID grammar. */
  refName: string;
  online: boolean;
}

/**
 * Out-of-band map carried with a sent message: marker identity → target
 * `serverId`. Unknown/ambiguous names are omitted (marker stays literal/visible).
 * The receiver MUST treat this as a hint and re-validate each `serverId` against
 * the owner's controlled-machine list — it is never an authorization input.
 */
export type SendMachineResolution = Record<string, string>;

/**
 * Compute the compose-time machine resolution for `text` against `machines`.
 * Pure. An identity that matches exactly one machine maps to its `serverId`;
 * unknown or ambiguous names are skipped (left literal). The `^^(name)` marker
 * text is intentionally NOT expanded — it stays visible so the agent sees the
 * referenced machine.
 */
export function buildResolvedMachines(
  text: string,
  machines: readonly MachineRef[],
): { text: string; resolvedMachines: SendMachineResolution; ambiguous: string[]; unresolved: string[] } {
  const names = parseMachineMarkers(text);
  const resolvedMachines: SendMachineResolution = {};
  const ambiguous: string[] = [];
  const unresolved: string[] = [];
  if (names.length === 0) return { text, resolvedMachines, ambiguous, unresolved };

  const byNodeId = new Map<string, string[]>();
  const byServerId = new Map<string, string[]>();
  const byRef = new Map<string, string[]>();
  for (const m of machines) {
    if (isControlledNodeId(m.nodeId)) {
      const nodeIds = byNodeId.get(m.nodeId) ?? [];
      nodeIds.push(m.serverId);
      byNodeId.set(m.nodeId, nodeIds);
    }
    if (typeof m.serverId === 'string' && m.serverId.trim()) {
      const sidKey = nfc(m.serverId.trim());
      const serverIds = byServerId.get(sidKey) ?? [];
      serverIds.push(m.serverId);
      byServerId.set(sidKey, serverIds);
    }
    const key = nfc(m.refName);
    const list = byRef.get(key) ?? [];
    list.push(m.serverId);
    byRef.set(key, list);
  }
  for (const name of names) {
    const target = classifyMachineTarget(name);
    const ids = target?.kind === 'node_id'
      ? byNodeId.get(target.value)
      : (byServerId.get(name) ?? byRef.get(name));
    if (!ids || ids.length === 0) unresolved.push(name);
    else if (ids.length > 1) ambiguous.push(name);
    else resolvedMachines[name] = ids[0];
  }
  return { text, resolvedMachines, ambiguous, unresolved };
}

// ── Deprecated compatibility alias + mutable display name ───────────────────

export const CONTROL_BIDI_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
export const CONTROL_BIDI_GLOBAL_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Normalize an owner-supplied render-only machine name. A deprecated legacy
 * `ref_name`, when present, is deliberately not changed by rename operations,
 * so historical `^^(name)` references remain valid.
 */
export function normalizeMachineDisplayName(raw: string): string | null {
  const normalized = nfc(raw).trim();
  if (!normalized || [...normalized].length > MACHINE_DISPLAY_NAME_MAX) return null;
  if (CONTROL_BIDI_RE.test(normalized)) return null;
  return normalized;
}

/** Derive a render-only display name from untrusted hostname/os (control/bidi stripped). */
export function deriveDisplayName(hostname: string, os: string): string {
  const h = nfc(hostname).replace(CONTROL_BIDI_GLOBAL_RE, '').trim();
  const o = nfc(os).replace(CONTROL_BIDI_GLOBAL_RE, '').trim();
  const combined = o ? `${h} (${o})` : h;
  return combined.slice(0, MACHINE_DISPLAY_NAME_MAX);
}

/** Out-of-band selected target controlled node carried on `session.send`. */
export interface SendTargetMachine {
  nodeId: string;
  displayName?: string;
}

/**
 * Sanitize a target machine's display name for placement inside an XML
 * attribute on a single line (strips control/bidi characters, newlines, quotes,
 * and angle brackets).
 */
export function sanitizeTargetMachineDisplayName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = nfc(raw)
    .replace(CONTROL_BIDI_GLOBAL_RE, '')
    .replace(/[<>"\r\n]/g, '')
    .trim();
  if (!cleaned) return undefined;
  return [...cleaned].slice(0, MACHINE_DISPLAY_NAME_MAX).join('');
}

const TARGET_MACHINE_PREAMBLE_RE = /<imcodes-target-machine\b[^>]*\bnodeId="([1-9][0-9]{9})"[^>]*>[\s\S]*?<\/imcodes-target-machine>/g;
const TARGET_MACHINE_SINGLE_RE = /<imcodes-target-machine\b[^>]*\bnodeId="([1-9][0-9]{9})"[^>]*>[\s\S]*?<\/imcodes-target-machine>/;

/** Extract the canonical 10-digit nodeId from a rendered target-machine preamble, if present. */
export function extractTargetMachineNodeIdFromPreamble(preamble: string | undefined | null): string | undefined {
  if (typeof preamble !== 'string' || !preamble) return undefined;
  const match = TARGET_MACHINE_SINGLE_RE.exec(preamble);
  return match?.[1] && isControlledNodeId(match[1]) ? match[1] : undefined;
}

/** Extract only the `<imcodes-target-machine ...>` XML element from a composite preamble, if present. */
export function extractTargetMachinePreamble(preamble: string | undefined | null): string | undefined {
  if (typeof preamble !== 'string' || !preamble) return undefined;
  const match = TARGET_MACHINE_SINGLE_RE.exec(preamble);
  if (!match?.[0] || !match[1] || !isControlledNodeId(match[1])) return undefined;
  return match[0].trim();
}

/** Remove any `<imcodes-target-machine>` blocks from a preamble (used when keeping control commands raw). */
export function stripTargetMachinePreambles(preamble: string | undefined | null): string {
  if (typeof preamble !== 'string' || !preamble) return '';
  return preamble.replace(TARGET_MACHINE_PREAMBLE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Build the concise per-turn `<imcodes-target-machine>` agent preamble for a
 * user-selected controlled node. Returns `undefined` if `raw` does not carry a
 * valid canonical 10-digit controlled nodeId.
 */
export function buildTargetMachinePreamble(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const nodeId = typeof obj.nodeId === 'string' ? obj.nodeId.trim() : '';
  if (!isControlledNodeId(nodeId)) return undefined;
  const name = sanitizeTargetMachineDisplayName(obj.displayName);
  const attrs = name ? `nodeId="${nodeId}" name="${name}"` : `nodeId="${nodeId}"`;
  return `<imcodes-target-machine ${attrs}>User's selected "this/local computer" (may differ from daemon host). For actions/files/GUI on the user's PC, route via exec_remote/computer_use_call/send_file_to_machine/fetch_file_from_machine with machine="${nodeId}".</imcodes-target-machine>`;
}
