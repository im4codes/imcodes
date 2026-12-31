import type { WorkspaceBounds, WindowGeometry } from './desktop-window-maximize.js';
import { getFrontmostSubSessionId, type MutableDesktopWindowStack } from './window-stack.js';
import {
  CLOUD_DOC_CITATION_PREFIX,
  CLOUD_DOC_NAME_MAX_CHARS,
  formatCloudDocCitation,
  sanitizeCloudDocCitationId,
  sanitizeCloudDocQuoteName,
} from '../../shared/cloud-docs.js';
import {
  sanitizeRemoteDesktopCitationId,
  sanitizeRemoteDesktopCitationName,
} from '../../shared/remote-desktop-reference.js';
import {
  formatMachineComposerReference,
} from '../../shared/machine-reference.js';

export { sanitizeCloudDocQuoteName, sanitizeRemoteDesktopCitationName };

export type CloudDocQuoteTarget =
  | {
      kind: 'cloud_doc';
      docId: string;
      name: string;
      mimeType?: string;
    }
  | {
      kind: 'server_file';
      path: string;
      name: string;
      serverId?: string;
    }
  | {
      kind: 'remote_desktop';
      id: string;
      serverId: string;
      nodeId?: string;
      name: string;
    };

export type ResolvedQuoteDestination =
  | { kind: 'sub'; subId: string; sessionName: string; label?: string | null }
  | { kind: 'main'; sessionName: string };

const DEFAULT_DOCK_MIN_W = 420;
const DEFAULT_DOCK_MIN_H = 360;
const DEFAULT_DOCK_GAP_ABOVE_COMPOSER_PX = 12;
const DEFAULT_DOCK_EDGE_PADDING_PX = 8;
const DEFAULT_FALLBACK_COMPOSER_RESERVE_PX = 140;

export function getCloudDocQuoteKey(target: CloudDocQuoteTarget): string {
  if (target.kind === 'cloud_doc') {
    return `cloud_doc:${sanitizeCloudDocCitationId(target.docId)}`;
  }
  if (target.kind === 'remote_desktop') {
    return `remote_desktop:${sanitizeRemoteDesktopCitationId(target.id)}`;
  }
  return `server_file:${target.serverId ?? ''}:${sanitizeCloudDocCitationId(target.path)}`;
}

/**
 * Formats an inline quote reference for composer insertion.
 * Ends with a trailing space and intentionally avoids leading inline triggers (`@`, `;`, `^`, `%`, `/`)
 * on cloud_doc references so composer popups do not open unexpectedly.
 */
export function formatCloudDocQuoteText(target: CloudDocQuoteTarget): string {
  return `${formatCloudDocQuoteBadge(target)} `;
}

/**
 * Formats a compact, self-identifying quote string for SessionControls `quotes` pills.
 */
export function formatCloudDocQuoteBadge(target: CloudDocQuoteTarget): string {
  if (target.kind === 'cloud_doc') {
    return formatCloudDocCitation(target.name, target.docId);
  }
  if (target.kind === 'remote_desktop') {
    const cleanId = sanitizeRemoteDesktopCitationId(target.id);
    const cleanName = sanitizeRemoteDesktopCitationName(typeof target.name === 'string' ? target.name : '');
    if (!cleanId) return cleanName;
    return formatMachineComposerReference(cleanId, cleanName);
  }
  const cleanPath = sanitizeCloudDocCitationId(target.path);
  return cleanPath.startsWith('@') ? cleanPath : `@${cleanPath}`;
}

export interface ResolveCloudDocQuoteTargetInput {
  openSubIds: ReadonlySet<string>;
  stack?: MutableDesktopWindowStack | null;
  focusedSubId?: string | null;
  subSessions: ReadonlyArray<{ id: string; sessionName: string; label?: string | null }>;
  activeSession: string | null | undefined;
}

export function resolveCloudDocQuoteTarget(
  input: ResolveCloudDocQuoteTargetInput,
): ResolvedQuoteDestination | null {
  const findOpenSub = (id: string | null | undefined) => {
    if (!id || !input.openSubIds.has(id)) return null;
    const sub = input.subSessions.find((item) => item.id === id);
    return sub?.sessionName
      ? ({ kind: 'sub', subId: sub.id, sessionName: sub.sessionName, label: sub.label } as const)
      : null;
  };

  const stackFrontmost = input.stack
    ? findOpenSub(getFrontmostSubSessionId(input.stack, input.openSubIds))
    : null;
  if (stackFrontmost) return stackFrontmost;

  const focusedSub = findOpenSub(input.focusedSubId);
  if (focusedSub) return focusedSub;

  for (const sub of input.subSessions) {
    if (input.openSubIds.has(sub.id) && sub.sessionName) {
      return { kind: 'sub', subId: sub.id, sessionName: sub.sessionName, label: sub.label };
    }
  }

  if (input.activeSession) {
    return { kind: 'main', sessionName: input.activeSession };
  }
  return null;
}

export interface ComputeRightHalfCloudDocsGeometryInput {
  workspaceBounds: WorkspaceBounds;
  composerTopPx?: number | null;
  minW?: number;
  minH?: number;
  gapAboveComposerPx?: number;
  edgePaddingPx?: number;
}

/**
 * Docks Cloud Docs to the right half of the workspace with its bottom edge
 * positioned above the active main session's bottom composer bar.
 */
export function computeRightHalfUnobstructedCloudDocsGeometry(
  input: ComputeRightHalfCloudDocsGeometryInput,
): WindowGeometry {
  const { workspaceBounds } = input;
  const minW = Math.max(240, input.minW ?? DEFAULT_DOCK_MIN_W);
  const minH = Math.max(240, input.minH ?? DEFAULT_DOCK_MIN_H);
  const gap = Math.max(0, input.gapAboveComposerPx ?? DEFAULT_DOCK_GAP_ABOVE_COMPOSER_PX);
  const pad = Math.max(0, input.edgePaddingPx ?? DEFAULT_DOCK_EDGE_PADDING_PX);

  const boundsX = Number.isFinite(workspaceBounds.x) ? workspaceBounds.x : 0;
  const boundsY = Number.isFinite(workspaceBounds.y) ? workspaceBounds.y : 0;
  const boundsW = Math.max(minW, Number.isFinite(workspaceBounds.w) ? workspaceBounds.w : minW);
  const boundsH = Math.max(minH, Number.isFinite(workspaceBounds.h) ? workspaceBounds.h : minH);

  const halfW = Math.floor(boundsW / 2) - pad;
  const w = Math.round(Math.min(boundsW, Math.max(minW, halfW)));
  const rightPadding = w + pad <= boundsW ? pad : Math.max(0, boundsW - w);
  const x = Math.round(Math.max(boundsX, boundsX + boundsW - w - rightPadding));

  const boundsBottom = boundsY + boundsH;
  const rawBottomLimit = input.composerTopPx != null && Number.isFinite(input.composerTopPx)
    ? input.composerTopPx - gap
    : boundsBottom - DEFAULT_FALLBACK_COMPOSER_RESERVE_PX;
  const clampedBottom = Math.min(boundsBottom, rawBottomLimit);
  const availableAboveComposer = clampedBottom - boundsY;
  const y = Math.round(boundsY + Math.min(pad, Math.max(0, availableAboveComposer - minH)));
  const maxHeightAboveComposer = Math.max(200, Math.floor(clampedBottom - y));
  const h = Math.round(Math.min(boundsH, Math.max(Math.min(minH, maxHeightAboveComposer), maxHeightAboveComposer)));

  return { x, y, w, h };
}

/**
 * Formats the text segment to append to an existing composer value so it separates cleanly with one space when needed.
 */
export function formatCloudDocQuoteAppendText(existing: string, quoteText: string): string {
  const needsGap = existing.length > 0 && !/[\s\n]$/.test(existing);
  return `${needsGap ? ' ' : ''}${quoteText}`;
}

/**
 * Joins existing composer text with a newly quoted CloudDoc/file reference using a single separator space when needed.
 */
export function mergeCloudDocQuoteText(existing: string, quoteText: string): string {
  return `${existing}${formatCloudDocQuoteAppendText(existing, quoteText)}`;
}

export interface ExecuteCloudDocQuoteInput {
  target: CloudDocQuoteTarget;
  openSubIds: ReadonlySet<string>;
  stack?: MutableDesktopWindowStack | null;
  focusedSubId?: string | null;
  subSessions: ReadonlyArray<{ id: string; sessionName: string; label?: string | null }>;
  activeSession: string | null | undefined;
  isMobile: boolean;
  showCloudDocs: boolean;
  getInputElement: (sessionName: string) => HTMLDivElement | null;
  getWorkspaceBounds: () => WorkspaceBounds | null;
  bringSubToFront: (subId: string) => void;
  setShowCloudDocs: (open: boolean) => void;
  setDesktopCloudDocsMaximized: (maximized: boolean) => void;
  requestCloudDocsGeometry: (geometry: WindowGeometry) => void;
  appendComposerText: (inputEl: HTMLDivElement, text: string) => void;
  focusComposer: (inputEl: HTMLDivElement) => void;
  appendPendingPrefill: (sessionName: string, quoteText: string) => void;
  scheduleFrame?: (cb: () => void) => void;
}

/**
 * Routes a Cloud Docs quote action to the frontmost open sub-session or active main session,
 * unmaximizing and docking the desktop Cloud Docs FloatingPanel on the right half above the composer
 * whenever the destination is the desktop main session.
 */
export function executeCloudDocQuote(input: ExecuteCloudDocQuoteInput): ResolvedQuoteDestination | null {
  const destination = resolveCloudDocQuoteTarget({
    openSubIds: input.openSubIds,
    stack: input.stack,
    focusedSubId: input.focusedSubId,
    subSessions: input.subSessions,
    activeSession: input.activeSession,
  });
  if (!destination) return null;

  const quoteText = formatCloudDocQuoteText(input.target);
  const inputEl = input.getInputElement(destination.sessionName);

  if (destination.kind === 'sub') {
    if (!input.isMobile) {
      input.bringSubToFront(destination.subId);
    } else {
      input.setShowCloudDocs(false);
    }
  } else if (input.isMobile) {
    input.setShowCloudDocs(false);
  } else if (input.showCloudDocs) {
    const workspaceBounds = input.getWorkspaceBounds();
    if (workspaceBounds) {
      const composerHost = inputEl?.closest<HTMLElement>('.controls-wrapper') ?? inputEl;
      const composerRect = composerHost?.getBoundingClientRect();
      const composerTopPx = composerRect && composerRect.height > 0 ? composerRect.top : null;
      const dockedGeometry = computeRightHalfUnobstructedCloudDocsGeometry({
        workspaceBounds,
        composerTopPx,
        minW: DEFAULT_DOCK_MIN_W,
        minH: DEFAULT_DOCK_MIN_H,
      });
      input.setDesktopCloudDocsMaximized(false);
      input.requestCloudDocsGeometry(dockedGeometry);
    } else {
      input.setDesktopCloudDocsMaximized(false);
    }
  }

  const runAfterFrame = input.scheduleFrame
    ?? (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null);

  if (inputEl && inputEl.isConnected) {
    input.appendComposerText(inputEl, formatCloudDocQuoteAppendText(inputEl.textContent ?? '', quoteText));
    if (runAfterFrame) {
      runAfterFrame(() => {
        if (destination.kind === 'sub' && !input.isMobile) {
          input.bringSubToFront(destination.subId);
        }
        const liveEl = input.getInputElement(destination.sessionName);
        if (liveEl && liveEl.isConnected) {
          input.focusComposer(liveEl);
        }
      });
    }
  } else {
    input.appendPendingPrefill(destination.sessionName, quoteText);
    if (destination.kind === 'sub' && !input.isMobile && runAfterFrame) {
      runAfterFrame(() => {
        input.bringSubToFront(destination.subId);
      });
    }
  }

  return destination;
}

export interface CloudDocTextSegment {
  type: 'text' | 'cloud_doc';
  value: string;
  start: number;
  end: number;
  docId?: string;
  label?: string;
  kind?: 'quote' | 'id' | 'paired_file';
}

const CLOUD_DOC_ID_BODY = 'cdoc_[A-Za-z0-9_-]{4,}';
const CLOUD_DOC_ID_MAX_CHARS = 128;
const CLOUD_DOC_ID_EXACT_RE = new RegExp(`^\\s*(?:id\\s*=\\s*)?(${CLOUD_DOC_ID_BODY})\\s*$`);
const CLOUD_DOC_ID_GLOBAL_RE = new RegExp(`(?<![A-Za-z0-9_])(?:id\\s*=\\s*)?(${CLOUD_DOC_ID_BODY})(?![A-Za-z0-9_-])`, 'g');
const CLOUD_DOC_FIRST_ID_RE = new RegExp(`(?<![A-Za-z0-9_])(?:id\\s*=\\s*)?(${CLOUD_DOC_ID_BODY})(?![A-Za-z0-9_-])`);
const CLOUD_DOC_TRAILING_CANDIDATE_FILE_RE = /(?:\\\\[\w.$ -]+\\[\w.$ \\-]+|[A-Za-z]:\\(?:[\w.$ -]+\\)*[\w.$ -]+|(?:\.{1,2}[/\\]|~[/\\]|[/\\])?[^\s`'"<>()[\]{}（）【】《》「」『』,，;；:：!?！？。]+\.[A-Za-z0-9]{1,10})/g;
const CLOUD_DOC_GAP_OPEN_RE = /^[ \t]*(?:[`*_]+[ \t]*)?[（([【:：,，—-]/;
const CLOUD_DOC_GAP_DIRECT_ID_RE = /^[ \t]*(?:[`*_]+[ \t]*)?(?:id[ \t]*=[ \t]*)?$/;
const CLOUD_DOC_GAP_FORBIDDEN_RE = /[\r\n)）\]】。；;！？!?]|\.[A-Za-z0-9]{1,10}(?![A-Za-z0-9])/;

export type CloudDocQuoteScanResult =
  | { matched: true; end: number; docId: string; name: string; nextScanFrom: number }
  | { matched: false; nextScanFrom: number };

interface CloudDocWhitespaceCache {
  start: number;
  end: number;
}

function isCloudDocWhitespace(ch: string): boolean {
  if (ch <= ' ') {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
  }
  return ch.charCodeAt(0) >= 0x80 && /\s/.test(ch);
}

function skipCloudDocWhitespace(
  text: string,
  pos: number,
  wsCache?: CloudDocWhitespaceCache,
): number {
  let p = pos;
  if (wsCache && p >= wsCache.start && p < wsCache.end) {
    return wsCache.end;
  }
  while (p < text.length && isCloudDocWhitespace(text[p]!)) {
    if (wsCache && p >= wsCache.start && p < wsCache.end) {
      if (pos < wsCache.start) wsCache.start = pos;
      return wsCache.end;
    }
    p += 1;
  }
  if (wsCache && p > pos && p - pos >= 16 && p >= wsCache.end) {
    wsCache.start = pos;
    wsCache.end = p;
  }
  return p;
}

interface CloudDocScanCache {
  ws: CloudDocWhitespaceCache;
  pipeFrom: number;
  pipe: number;
  closeFrom: number;
  close: number;
  newlineFrom: number;
  newline: number;
  nestedFrom: number;
  nested: number;
}

function createCloudDocScanCache(): CloudDocScanCache {
  return {
    ws: { start: -1, end: -1 },
    pipeFrom: -1,
    pipe: -1,
    closeFrom: -1,
    close: -1,
    newlineFrom: -1,
    newline: -1,
    nestedFrom: -1,
    nested: -1,
  };
}

function cachedIndexOf(
  text: string,
  needle: string,
  from: number,
  cache: CloudDocScanCache,
  fromKey: 'pipeFrom' | 'closeFrom' | 'newlineFrom' | 'nestedFrom',
  idxKey: 'pipe' | 'close' | 'newline' | 'nested',
): number {
  const cachedFrom = cache[fromKey];
  const cachedIdx = cache[idxKey];
  if (cachedFrom !== -1 && from >= cachedFrom) {
    if (cachedIdx === -1 || from <= cachedIdx) {
      return cachedIdx;
    }
  }
  const found = text.indexOf(needle, from);
  cache[fromKey] = from;
  cache[idxKey] = found;
  return found;
}

/**
 * Scan one `[CloudDoc: <name> | id=<docId>]` quote tag starting at `start` in
 * strict O(n) linear time with zero regex backtracking. Malformed/unclosed tags
 * return `matched: false` with a strictly monotonic `nextScanFrom`.
 */
export function scanCloudDocQuoteTagAt(
  text: string,
  start: number,
  wsCache?: CloudDocWhitespaceCache,
  scanCache?: CloudDocScanCache,
): CloudDocQuoteScanResult {
  if (!text.startsWith(CLOUD_DOC_CITATION_PREFIX, start)) {
    return { matched: false, nextScanFrom: Math.min(text.length, start + 1) };
  }
  const activeWsCache = scanCache?.ws ?? wsCache;
  const bodyStart = start + CLOUD_DOC_CITATION_PREFIX.length;
  let firstNestedCandidate = -1;
  const recordNested = (pos: number): void => {
    if (
      firstNestedCandidate === -1
      && pos > start
      && text[pos] === '['
      && text.startsWith(CLOUD_DOC_CITATION_PREFIX, pos)
    ) {
      firstNestedCandidate = pos;
    }
  };
  const fail = (fallback: number): CloudDocQuoteScanResult => ({
    matched: false,
    nextScanFrom: firstNestedCandidate !== -1 ? firstNestedCandidate : fallback,
  });

  const p = skipCloudDocWhitespace(text, bodyStart, activeWsCache);
  if (p >= text.length) {
    return { matched: false, nextScanFrom: text.length };
  }
  if (text[p] === ']' || text[p] === '|') {
    return { matched: false, nextScanFrom: p + 1 };
  }

  const nameStart = p;
  const nameScanLimit = Math.min(text.length, nameStart + CLOUD_DOC_NAME_MAX_CHARS + 1);
  let pipeIdx = -1;
  let i = nameStart;

  if (scanCache) {
    // Cached path (used by `splitTextByCloudDocQuoteTags`): monotonic `indexOf` cache
    // avoids rescanning repeated `[CloudDoc: ` prefixes in O(n) total time.
    const rawPipeIdx = cachedIndexOf(text, '|', nameStart, scanCache, 'pipeFrom', 'pipe');
    if (rawPipeIdx === -1) {
      // No `|` exists anywhere ahead, so neither this nor any later tag can match.
      return { matched: false, nextScanFrom: text.length };
    }
    const nameCloseIdx = cachedIndexOf(text, ']', nameStart, scanCache, 'closeFrom', 'close');
    const newlineIdx = cachedIndexOf(text, '\n', nameStart, scanCache, 'newlineFrom', 'newline');
    let termIdx = -1;
    if (nameCloseIdx !== -1 && nameCloseIdx < nameScanLimit) termIdx = nameCloseIdx;
    if (newlineIdx !== -1 && newlineIdx < nameScanLimit && (termIdx === -1 || newlineIdx < termIdx)) {
      termIdx = newlineIdx;
    }

    i = nameScanLimit;
    if (rawPipeIdx < nameScanLimit && (termIdx === -1 || rawPipeIdx < termIdx)) {
      pipeIdx = rawPipeIdx;
      const nestedBeforePipe = cachedIndexOf(text, CLOUD_DOC_CITATION_PREFIX, nameStart, scanCache, 'nestedFrom', 'nested');
      if (nestedBeforePipe !== -1 && nestedBeforePipe < pipeIdx) {
        firstNestedCandidate = nestedBeforePipe;
      }
    } else if (termIdx !== -1) {
      return { matched: false, nextScanFrom: termIdx + 1 };
    } else {
      const nestedInWindow = cachedIndexOf(text, CLOUD_DOC_CITATION_PREFIX, nameStart, scanCache, 'nestedFrom', 'nested');
      if (nestedInWindow !== -1 && nestedInWindow < nameScanLimit) {
        firstNestedCandidate = nestedInWindow;
      }
    }
  } else {
    // Uncached path (used by `ChatMarkdown` tokenizer & `parseCloudDocQuoteTag`):
    // stay strictly bounded to the name window so short tags before a huge tail stay O(1).
    while (i < nameScanLimit) {
      const ch = text[i]!;
      if (ch === '|') {
        pipeIdx = i;
        break;
      }
      if (ch === ']' || ch === '\n') {
        return { matched: false, nextScanFrom: i + 1 };
      }
      recordNested(i);
      i += 1;
    }
  }

  if (pipeIdx === -1) {
    // Allow trailing whitespace past the 300-char non-whitespace name cap before `|`.
    i = skipCloudDocWhitespace(text, i, activeWsCache);
    if (i < text.length && text[i] === '|') {
      pipeIdx = i;
    } else if (i < text.length && (text[i] === ']' || text[i] === '\n')) {
      return { matched: false, nextScanFrom: i + 1 };
    } else if (i >= text.length) {
      return { matched: false, nextScanFrom: text.length };
    } else {
      // Preserve any nested candidate (including one whose leading whitespace
      // runs through `i` and therefore does not count toward name length).
      // The shared whitespace cache avoids rescanning the same whitespace run.
      recordNested(i);
      return fail(Math.max(bodyStart, i));
    }
  }

  const name = text.slice(nameStart, pipeIdx).trim();
  if (!name || name.length > CLOUD_DOC_NAME_MAX_CHARS) {
    return fail(pipeIdx + 1);
  }

  const q = skipCloudDocWhitespace(text, pipeIdx + 1, activeWsCache);
  if (!text.startsWith('id=', q)) {
    recordNested(q);
    return fail(Math.max(pipeIdx + 1, q));
  }

  const idStart = q + 3;
  const idScanLimit = Math.min(text.length, idStart + CLOUD_DOC_ID_MAX_CHARS + 1);
  let closeIdx = -1;
  let j = idStart;
  while (j < idScanLimit) {
    const ch = text[j]!;
    if (ch === ']') {
      closeIdx = j;
      break;
    }
    if (isCloudDocWhitespace(ch)) {
      return fail(j + 1);
    }
    recordNested(j);
    j += 1;
  }
  if (closeIdx === -1) {
    return fail(Math.max(idStart, j));
  }

  const docId = text.slice(idStart, closeIdx);
  if (!docId || docId.length > CLOUD_DOC_ID_MAX_CHARS) {
    return fail(closeIdx + 1);
  }

  return {
    matched: true,
    end: closeIdx + 1,
    docId,
    name,
    nextScanFrom: closeIdx + 1,
  };
}

/** Parse an exact `[CloudDoc: <name> | id=<docId>]` quote token. */
export function parseCloudDocQuoteTag(text: string): { docId: string; name: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(CLOUD_DOC_CITATION_PREFIX)) return null;
  const match = scanCloudDocQuoteTagAt(trimmed, 0);
  if (!match.matched || match.end !== trimmed.length) return null;
  return { docId: match.docId, name: match.name };
}

/** Extract an exact `cdoc_...` or `id=cdoc_...` token (trimmed). */
export function extractCloudDocIdToken(text: string): { docId: string; raw: string } | null {
  const match = CLOUD_DOC_ID_EXACT_RE.exec(text);
  if (!match) return null;
  return { docId: match[1]!, raw: text.trim() };
}

/**
 * Determine whether text immediately following a file reference pairs that file
 * with a `cdoc_...` Cloud Doc ID on the same clause/line.
 */
export function findPairedCloudDocIdInTrailingText(followingText: string): string | null {
  if (!followingText) return null;
  const newlineIdx = followingText.search(/[\r\n]/);
  const sameLine = newlineIdx >= 0 ? followingText.slice(0, newlineIdx) : followingText;
  const window = sameLine.slice(0, 120);
  const idMatch = CLOUD_DOC_FIRST_ID_RE.exec(window);
  if (!idMatch || idMatch.index === undefined) return null;
  const gap = window.slice(0, idMatch.index);
  if (gap.length > 80) return null;
  if (!CLOUD_DOC_GAP_OPEN_RE.test(gap) && !CLOUD_DOC_GAP_DIRECT_ID_RE.test(gap)) {
    return null;
  }
  if (CLOUD_DOC_GAP_FORBIDDEN_RE.test(gap)) return null;
  return idMatch[1]!;
}

/** Split text by `[CloudDoc: <name> | id=<docId>]` quote tags first (before URL/path parsing) in O(n) linear time. */
export function splitTextByCloudDocQuoteTags(text: string): CloudDocTextSegment[] {
  if (!text) return [];
  if (!text.includes(CLOUD_DOC_CITATION_PREFIX)) {
    return [{ type: 'text', value: text, start: 0, end: text.length }];
  }
  const segments: CloudDocTextSegment[] = [];
  const scanCache = createCloudDocScanCache();
  let lastEmit = 0;
  let scanFrom = 0;
  while (scanFrom < text.length) {
    const start = text.indexOf(CLOUD_DOC_CITATION_PREFIX, scanFrom);
    if (start === -1) break;
    const match = scanCloudDocQuoteTagAt(text, start, scanCache.ws, scanCache);
    if (!match.matched) {
      scanFrom = match.nextScanFrom;
      continue;
    }
    if (start > lastEmit) {
      segments.push({ type: 'text', value: text.slice(lastEmit, start), start: lastEmit, end: start });
    }
    segments.push({
      type: 'cloud_doc',
      value: text.slice(start, match.end),
      start,
      end: match.end,
      docId: match.docId,
      label: match.name,
      kind: 'quote',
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
 * Split a non-URL plain-text segment into `cdoc_...` references, paired filename+cdoc_...
 * references, and plain text. Unpaired ordinary file paths remain in `'text'` segments.
 */
export function splitPlainTextByCloudDocIds(text: string): CloudDocTextSegment[] {
  if (!text || !text.includes('cdoc_')) {
    return text ? [{ type: 'text', value: text, start: 0, end: text.length }] : [];
  }

  const idMatches: Array<{ start: number; end: number; raw: string; docId: string }> = [];
  CLOUD_DOC_ID_GLOBAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CLOUD_DOC_ID_GLOBAL_RE.exec(text)) !== null) {
    idMatches.push({
      start: m.index,
      end: m.index + m[0].length,
      raw: m[0],
      docId: m[1]!,
    });
  }
  if (idMatches.length === 0) {
    return [{ type: 'text', value: text, start: 0, end: text.length }];
  }

  const cloudSpans: CloudDocTextSegment[] = [];
  let searchFloor = 0;
  for (const idHit of idMatches) {
    const windowStart = Math.max(searchFloor, idHit.start - 120);
    const prefix = text.slice(windowStart, idHit.start);
    let lastCand: { start: number; end: number; raw: string } | null = null;
    CLOUD_DOC_TRAILING_CANDIDATE_FILE_RE.lastIndex = 0;
    let fm: RegExpExecArray | null;
    while ((fm = CLOUD_DOC_TRAILING_CANDIDATE_FILE_RE.exec(prefix)) !== null) {
      lastCand = {
        start: windowStart + fm.index,
        end: windowStart + fm.index + fm[0].length,
        raw: fm[0],
      };
    }
    if (lastCand && findPairedCloudDocIdInTrailingText(text.slice(lastCand.end)) === idHit.docId) {
      cloudSpans.push({
        type: 'cloud_doc',
        value: lastCand.raw,
        start: lastCand.start,
        end: lastCand.end,
        docId: idHit.docId,
        label: lastCand.raw,
        kind: 'paired_file',
      });
    }
    cloudSpans.push({
      type: 'cloud_doc',
      value: idHit.raw,
      start: idHit.start,
      end: idHit.end,
      docId: idHit.docId,
      label: idHit.raw,
      kind: 'id',
    });
    searchFloor = idHit.end;
  }

  const out: CloudDocTextSegment[] = [];
  let cursor = 0;
  for (const span of cloudSpans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) {
      out.push({ type: 'text', value: text.slice(cursor, span.start), start: cursor, end: span.start });
    }
    out.push(span);
    cursor = span.end;
  }
  if (cursor < text.length) {
    out.push({ type: 'text', value: text.slice(cursor), start: cursor, end: text.length });
  }
  return out;
}
