/**
 * Opt-in, bounded navigation diagnostic ring buffer for diagnosing
 * Workspace Aggregate cross-server tab-switch bounces and `.tab-bar`
 * scroll-reset flashes.
 *
 * Zero overhead by default: when disabled (the default unless
 * `localStorage.imcodes_nav_debug === '1'` or `window.__imcodesNavDebug.setEnabled(true)`),
 * `recordNavDebug` returns immediately with no stack capture, no URL parsing,
 * no allocations, and no console output.
 *
 * Strict secret/PII redaction: serverIds, sessionNames, and sharedEntryIds are
 * mapped to anonymous per-trace labels (`srv#1`, `ses#1`, `shr#1`), hash paths
 * are emitted strictly using those anonymous labels, and stack-frame URLs have
 * query strings and hash fragments stripped.
 */

export interface NavDebugEntry {
  seq: number;
  ts: number;
  event: string;
  source?: string | null;
  fromServerId?: string | null;
  fromSession?: string | null;
  toServerId?: string | null;
  toSession?: string | null;
  shareTargetKind?: string | null;
  sharedEntryId?: string | null;
  sharedOpenGen?: number;
  workspaceOpenSeq?: number;
  externalGen?: number;
  scrollLeft?: number;
  activeTabIndex?: number;
  note?: string | null;
  hash: string;
  stack: string[];
}

export interface NavDebugApi {
  readonly maxEntries: number;
  readonly entries: NavDebugEntry[];
  isEnabled(): boolean;
  setEnabled(enabled: boolean): void;
  getEntries(): NavDebugEntry[];
  clear(): void;
  setConsoleEnabled(enabled: boolean): void;
}

declare global {
  interface Window {
    __imcodesNavDebug?: NavDebugApi;
  }
}

const MAX_NAV_DEBUG_ENTRIES = 100;
const DEBUG_STORAGE_KEY = 'imcodes_nav_debug';
const BOUNCE_WARN_WINDOW_MS = 2000;

let debugSeq = 0;
let enabledOverride: boolean | null = null;
let consoleEnabledOverride: boolean | null = null;
let lastExplicitSwitch: {
  ts: number;
  seq: number;
  event: string;
  fromServer: string | null;
  toServer: string;
  toSession: string | null;
} | null = null;
let lastBounceWarnTs = 0;
const buffer: NavDebugEntry[] = [];

const anonServers = new Map<string, string>();
const anonSessions = new Map<string, string>();
const anonShares = new Map<string, string>();

function anonymize(map: Map<string, string>, prefix: string, raw: string | null | undefined): string | null | undefined {
  if (raw === undefined || raw === null) return raw;
  const key = raw.trim();
  if (!key) return '';
  let label = map.get(key);
  if (!label) {
    label = `${prefix}#${map.size + 1}`;
    if (map.size >= 512) map.clear();
    map.set(key, label);
  }
  return label;
}

function resetAnonymizationMaps(): void {
  anonServers.clear();
  anonSessions.clear();
  anonShares.clear();
}

export function isNavDebugEnabled(): boolean {
  if (enabledOverride !== null) return enabledOverride;
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(DEBUG_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function isVerboseConsoleEnabled(): boolean {
  if (consoleEnabledOverride !== null) return consoleEnabledOverride;
  return isNavDebugEnabled();
}

function sanitizeHash(rawHash: string): string {
  if (!rawHash) return '';
  try {
    const trimmed = rawHash.replace(/^#\/?/, '');
    if (!trimmed) return '';
    const queryIdx = trimmed.indexOf('?');
    const pathPart = queryIdx >= 0 ? trimmed.slice(0, queryIdx) : trimmed;
    const queryPart = queryIdx >= 0 ? trimmed.slice(queryIdx + 1) : '';
    const pathNoFrag = pathPart.split('#', 1)[0] ?? '';
    const segments = pathNoFrag.split('/').filter(Boolean);
    if (segments.length === 0) return '';
    const srv = anonymize(anonServers, 'srv', decodeSegmentSafe(segments[0]!));
    const ses = segments.length > 1 ? anonymize(anonSessions, 'ses', decodeSegmentSafe(segments[1]!)) : null;
    const params = new URLSearchParams(queryPart.split('#', 1)[0] ?? '');
    const shared = params.get('shared');
    const shr = shared ? anonymize(anonShares, 'shr', shared) : null;
    let out = `#/${srv}`;
    if (ses) out += `/${ses}`;
    if (shr) out += `?shared=${shr}`;
    return out;
  } catch {
    return '#/<redacted>';
  }
}

function decodeSegmentSafe(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return '<invalid>';
  }
}

function sanitizeStackFrame(line: string): string {
  // Match any URL-like token (`scheme://...`), preserve an optional trailing `:line[:col]`,
  // and strip everything from the first `?` or `#` onward (even when query/fragment values contain `:`).
  const sanitized = line.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^)\s]+?)(:\d+(?::\d+)?)?(?=[)\s]|$)/g,
    (_full, rawUrl: string, loc?: string) => {
      const cutIdx = (() => {
        const q = rawUrl.indexOf('?');
        const h = rawUrl.indexOf('#');
        if (q < 0) return h;
        if (h < 0) return q;
        return Math.min(q, h);
      })();
      const base = cutIdx >= 0 ? rawUrl.slice(0, cutIdx) : rawUrl;
      if (!base || base.includes('?') || base.includes('#')) {
        return `<redacted>${loc ?? ''}`;
      }
      return `${base}${loc ?? ''}`;
    },
  );
  // Defense-in-depth for non-scheme URL-like tokens that still carry query or fragment markers.
  if (sanitized.includes('?') || sanitized.includes('#')) {
    const locMatch = sanitized.match(/(:\d+(?::\d+)?)\s*\)?\s*$/);
    return `<redacted>${locMatch ? locMatch[1] : ''}`;
  }
  return sanitized;
}

export function captureNavDebugStack(): string[] {
  if (!isNavDebugEnabled()) return [];
  try {
    const raw = new Error().stack;
    if (!raw) return [];
    const lines = raw.split('\n').slice(1).map((line) => line.trim()).filter(Boolean);
    return lines
      .filter((line) => !line.includes('recordNavDebug') && !line.includes('captureNavDebugStack'))
      .slice(0, 6)
      .map(sanitizeStackFrame);
  } catch {
    return [];
  }
}

function ensureGlobalApi(): void {
  if (typeof window === 'undefined') return;
  if (window.__imcodesNavDebug) return;
  window.__imcodesNavDebug = {
    maxEntries: MAX_NAV_DEBUG_ENTRIES,
    entries: buffer,
    isEnabled: () => isNavDebugEnabled(),
    setEnabled: (enabled: boolean) => {
      enabledOverride = Boolean(enabled);
    },
    getEntries: () => buffer.slice(),
    clear: () => {
      buffer.length = 0;
      lastExplicitSwitch = null;
      resetAnonymizationMaps();
    },
    setConsoleEnabled: (enabled: boolean) => {
      consoleEnabledOverride = Boolean(enabled);
    },
  };
}

if (typeof window !== 'undefined') {
  ensureGlobalApi();
}

export type RecordNavDebugInput = Omit<NavDebugEntry, 'seq' | 'ts' | 'hash' | 'stack'> & {
  explicit?: boolean;
  stack?: string[];
};

const NON_EXPLICIT_BOUNCE_SOURCES = new Set([
  'startup',
  'fallback_recovery',
  'downgraded_retry',
  'downgraded_fallback',
]);

export function recordNavDebug(input: RecordNavDebugInput): void {
  if (!isNavDebugEnabled()) return;
  try {
    if (typeof window === 'undefined') return;
    ensureGlobalApi();
    const now = Date.now();
    const rawToServer = input.toServerId ?? null;
    const rawFromServer = input.fromServerId ?? null;
    const entry: NavDebugEntry = {
      seq: ++debugSeq,
      ts: now,
      event: input.event,
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.fromServerId !== undefined ? { fromServerId: anonymize(anonServers, 'srv', rawFromServer) } : {}),
      ...(input.fromSession !== undefined ? { fromSession: anonymize(anonSessions, 'ses', input.fromSession) } : {}),
      ...(input.toServerId !== undefined ? { toServerId: anonymize(anonServers, 'srv', rawToServer) } : {}),
      ...(input.toSession !== undefined ? { toSession: anonymize(anonSessions, 'ses', input.toSession) } : {}),
      ...(input.shareTargetKind !== undefined ? { shareTargetKind: input.shareTargetKind } : {}),
      ...(input.sharedEntryId !== undefined ? { sharedEntryId: anonymize(anonShares, 'shr', input.sharedEntryId) } : {}),
      ...(input.sharedOpenGen !== undefined ? { sharedOpenGen: input.sharedOpenGen } : {}),
      ...(input.workspaceOpenSeq !== undefined ? { workspaceOpenSeq: input.workspaceOpenSeq } : {}),
      ...(input.externalGen !== undefined ? { externalGen: input.externalGen } : {}),
      ...(input.scrollLeft !== undefined ? { scrollLeft: input.scrollLeft } : {}),
      ...(input.activeTabIndex !== undefined ? { activeTabIndex: input.activeTabIndex } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      hash: sanitizeHash(window.location?.hash ?? ''),
      stack: (input.stack ? input.stack.map(sanitizeStackFrame) : captureNavDebugStack()),
    };
    buffer.push(entry);
    if (buffer.length > MAX_NAV_DEBUG_ENTRIES) {
      buffer.splice(0, buffer.length - MAX_NAV_DEBUG_ENTRIES);
    }

    const isExplicit = Boolean(input.explicit || input.source === 'menu');
    if (isExplicit && rawToServer) {
      lastExplicitSwitch = {
        ts: now,
        seq: entry.seq,
        event: input.event,
        fromServer: anonymize(anonServers, 'srv', rawFromServer) ?? null,
        toServer: anonymize(anonServers, 'srv', rawToServer)!,
        toSession: anonymize(anonSessions, 'ses', input.toSession) ?? null,
      };
    } else if (
      input.event === 'handleOpenSharedEntry:commit'
      && rawToServer
      && lastExplicitSwitch
      && NON_EXPLICIT_BOUNCE_SOURCES.has(input.source ?? '')
      && anonymize(anonServers, 'srv', rawToServer) !== lastExplicitSwitch.toServer
      && now - lastExplicitSwitch.ts <= BOUNCE_WARN_WINDOW_MS
      && now - lastBounceWarnTs >= 250
    ) {
      lastBounceWarnTs = now;
      console.warn('[imcodes-nav-debug] cross-server bounce detected', {
        afterSwitch: lastExplicitSwitch,
        bouncedTo: entry,
      });
    } else if (isVerboseConsoleEnabled()) {
      console.info('[imcodes-nav-debug]', entry);
    }
  } catch {
    // Diagnostic tracing must never break navigation.
  }
}

export function resetNavDebugForTests(): void {
  try {
    debugSeq = 0;
    enabledOverride = null;
    consoleEnabledOverride = null;
    lastExplicitSwitch = null;
    lastBounceWarnTs = 0;
    buffer.length = 0;
    resetAnonymizationMaps();
    if (typeof window !== 'undefined') {
      delete window.__imcodesNavDebug;
    }
  } catch {
    // Ignore in restricted environments.
  }
}
