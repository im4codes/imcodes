/**
 * Watches Claude Code JSONL transcript files for structured events.
 *
 * Claude Code writes every conversation turn to:
 *   ~/.claude/projects/{projectKey}/{sessionId}.jsonl
 *
 * Each line is a JSON object with type "assistant", "user", "result", or "system".
 * This watcher tails the active JSONL file and emits structured timeline events —
 * far more reliable than parsing raw PTY terminal output.
 *
 * Integration:
 *   - startWatching(sessionName, projectDir) when a claude-code session starts
 *   - stopWatching(sessionName) when it stops
 */

import { watch, readdir, stat, open, mkdir, writeFile } from 'fs/promises';
import { readdirSync, statSync } from 'fs';
import type { FileChangeInfo } from 'fs/promises';
import { createHash } from 'crypto';
import { join, dirname, basename } from 'path';
import { homedir } from 'os';
import { timelineEmitter } from './timeline-emitter.js';
import { TIMELINE_SUPPRESS_PUSH_FIELD } from '../../shared/push-notifications.js';
import logger from '../util/logger.js';
import { resolveContextWindow } from '../util/model-context.js';
import * as ccPresetsModule from './cc-presets.js';
import * as sessionStoreModule from '../store/session-store.js';
import { USAGE_CONTEXT_WINDOW_SOURCES } from '../../shared/usage-context-window.js';
import { registerWatcherControl, unregisterWatcherControl, type WatcherControl } from './watcher-controls.js';
import {
  createParseContext,
  forgetSession as forgetSessionInCtx,
  parseLines as parseLinesInCtx,
  type EmitInstruction,
  type ParseContext,
  type ParseLineInput,
} from './jsonl-parse-core.js';
import { jsonlParsePool, isJsonlWorkerEnabled } from './jsonl-parse-pool.js';
import {
  bindDarwinRegularFileWatch,
  isCandidateNewerRegularFile,
  isEnoentError,
  sameRegularFileIdentity,
  statRegularFile,
  stopRegularFileWatch,
  type RegularFileIdentity,
  type RegularFileWatchBinding,
} from './regular-file-watch.js';

// ── Path helpers ──────────────────────────────────────────────────────────────

/** Compute a filesystem-safe project key from an absolute path.
 *  Replaces / \ and : with '-'. Used by Claude Code and Codex watchers.
 *  Exported for reuse and testing. */
export function projectPathKey(absPath: string): string {
  return absPath.replace(/\/+$/, '').replace(/[/\\\\:]/g, '-');
}

function readOptionalExport<T>(mod: object, key: string): T | undefined {
  // Guard with Object.keys so partial vi.mock() factories never trip Vitest's missing-export Proxy trap.
  return Object.keys(mod).includes(key) ? ((mod as Record<string, unknown>)[key] as T | undefined) : undefined;
}

function resolveWatcherPresetContextWindow(sessionName: string, ccSessionId?: string): number | undefined {
  const getByCcSession = readOptionalExport<(id: string) => number | undefined>(ccPresetsModule, 'getSessionContextWindow');
  const fromCcSession = ccSessionId ? getByCcSession?.(ccSessionId) : undefined;
  if (typeof fromCcSession === 'number' && Number.isFinite(fromCcSession) && fromCcSession > 0) {
    return fromCcSession;
  }
  const getSessionFn = readOptionalExport<(name: string) => { ccPreset?: string; presetContextWindow?: number } | null>(
    sessionStoreModule,
    'getSession',
  );
  const session = getSessionFn?.(sessionName);
  if (!session?.ccPreset) return undefined;
  const getCached = readOptionalExport<(name?: string | null) => number | undefined>(
    ccPresetsModule,
    'getCachedPresetContextWindow',
  );
  const fromPresetCache = getCached?.(session.ccPreset);
  if (typeof fromPresetCache === 'number' && Number.isFinite(fromPresetCache) && fromPresetCache > 0) {
    return fromPresetCache;
  }
  const persisted = session.presetContextWindow;
  return typeof persisted === 'number' && Number.isFinite(persisted) && persisted > 0 ? persisted : undefined;
}

// Keep old name as alias for internal use
const claudeProjectKey = projectPathKey;

/** Return the ~/.claude/projects/{key} directory for a given work dir. */
export function claudeProjectDir(workDir: string): string {
  const key = claudeProjectKey(workDir);
  return join(homedir(), '.claude', 'projects', key);
}

/**
 * Scan ~/.claude/projects/* for {sessionId}.jsonl.
 * UUID is globally unique so we don't need the project key to locate it.
 * Returns the real path if found, null otherwise.
 */
export function scanForJsonlBySessionId(sessionId: string): string | null {
  const projectsRoot = join(homedir(), '.claude', 'projects');
  const filename = `${sessionId}.jsonl`;
  let dirs: string[];
  try {
    dirs = readdirSync(projectsRoot);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const candidate = join(projectsRoot, d, filename);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* not here */ }
  }
  return null;
}

/**
 * Locate a Claude Code transcript file by session UUID.
 * First scans ~/.claude/projects/* (robust against project-key changes),
 * then falls back to the deterministic path for seed creation.
 */
export function findJsonlPathBySessionId(workDir: string, sessionId: string): string {
  return scanForJsonlBySessionId(sessionId) ?? join(claudeProjectDir(workDir), `${sessionId}.jsonl`);
}

/**
 * Ensure a minimally valid Claude Code transcript file exists so `claude --resume <uuid>`
 * has a deterministic landing point even on a cold start.
 */
export async function ensureClaudeSessionFile(sessionId: string, cwd: string): Promise<string> {
  const filePath = findJsonlPathBySessionId(cwd, sessionId);
  try {
    await stat(filePath);
    return filePath;
  } catch { /* create below */ }

  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });

  // Keep content minimal — CC reads CLAUDE.md on its own.
  // Complex content (with special chars from CLAUDE.md/memory) can crash CC's session picker.
  const content = `Restored/bootstrapped Claude Code session for project: ${cwd}`;
  // CC ≥2.1.88: --resume crashes if the JSONL key order or spacing differs from
  // CC's own output format. Line 1 (user) uses JSON.stringify (key order matches CC).
  // Lines 2+3 use hardcoded templates to guarantee byte-identical format.
  const { randomUUID } = await import('node:crypto');
  const ts = new Date(Date.now() - 3600_000).toISOString();
  const seedLine = JSON.stringify({
    type: 'user',
    message: { role: 'user', content },
    timestamp: ts,
    cwd,
    sessionId,
    version: '2.1.79',
  });
  const msgId = randomUUID();
  const escapedCwd = JSON.stringify(cwd).slice(1, -1);
  const data = [
    seedLine,
    `{"type":"file-history-snapshot","messageId":"${msgId}","snapshot":{"messageId":"${msgId}","trackedFileBackups":{},"timestamp":"${ts}"},"isSnapshotUpdate":false}`,
    `{"parentUuid":null,"isSidechain":false,"type":"assistant","uuid":"${randomUUID()}","timestamp":"${ts}","message":{"id":"${randomUUID()}","container":null,"model":"<synthetic>","role":"assistant","stop_reason":"stop_sequence","stop_sequence":"","type":"message","usage":{"input_tokens":0,"output_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"server_tool_use":{"web_search_requests":0,"web_fetch_requests":0},"service_tier":null,"cache_creation":{"ephemeral_1h_input_tokens":0,"ephemeral_5m_input_tokens":0},"inference_geo":null,"iterations":null,"speed":null},"content":[{"type":"text","text":"No response requested."}],"context_management":null},"isApiErrorMessage":false,"userType":"external","entrypoint":"cli","cwd":"${escapedCwd}","sessionId":"${sessionId}","version":"2.1.81","gitBranch":"master"}`,
  ].join('\n') + '\n';
  await writeFile(filePath, data, 'utf8');
  logger.info({ sessionId, filePath }, 'jsonl-watcher: created Claude seed transcript');
  return filePath;
}

/** Find the most recently modified regular .jsonl file in a directory. */
async function findLatestJsonl(
  dir: string,
  filter?: (filePath: string) => boolean,
): Promise<string | null> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return null;
  }
  const jsonls = entries.filter((e) => e.endsWith('.jsonl'));
  if (jsonls.length === 0) return null;

  const withStats = await Promise.all(
    jsonls.map(async (f) => {
      const fp = join(dir, f);
      if (filter && !filter(fp)) return null;
      const s = await statRegularFile(fp);
      if (!s) return null;
      return { fp, mtime: s.mtimeMs };
    }),
  );
  const sorted = withStats
    .filter((x): x is { fp: string; mtime: number } => x !== null)
    .sort((a, b) => b.mtime - a.mtime);
  return sorted[0]?.fp ?? null;
}

// ── JSONL parsing ─────────────────────────────────────────────────────────────
//
// The heavy parsing (JSON.parse + regex + block interpretation) lives in the
// pure `jsonl-parse-core` module so it can run either on the main thread or
// in the `jsonl-parse-worker` thread without diverging. The watcher itself
// only owns I/O and event dispatch.
//
// Strategy:
//   - Default: drained batches are parsed synchronously on main using
//     `mainParseCtx`. Code path identical to pre-worker behaviour.
//   - Opt-in `IM4CODES_JSONL_WORKER=1`: drained batches ship to the worker
//     pool; crash / timeout automatically falls back to the main-thread
//     context (same pure parser). Intended for deployments that observe
//     main-loop pressure from heavy Claude JSONL streams.
//
// `emitRecentHistory` (one-shot at session start) always runs on main using a
// throwaway context, because (a) it's infrequent and (b) we want to filter
// `usage.update` events and emit the snapshot at the end instead.

/** Main-thread fallback state (only used when worker disabled or failed). */
const mainParseCtx: ParseContext = createParseContext();
const JSONL_DRAIN_MAX_BYTES = 1024 * 1024;

// ── Per-session watcher state ─────────────────────────────────────────────────

type WatcherStatus = 'waiting_for_file' | 'active' | 'degraded' | 'stopped';

interface WatcherState {
  projectDir: string;
  activeFile: string | null;
  fileOffset: number; // byte offset — only read lines written after watch start
  abort: AbortController;
  stopped: boolean;
  /** Per-active-file kqueue watcher used on Darwin (avoids directory FSEventStreamStop stalls). */
  fileWatch: RegularFileWatchBinding;
  /** Last observed regular-file identity (`path`, `dev`, `ino`) for replacement/recovery detection. */
  activeFileIdentity?: RegularFileIdentity;
  pollTimer?: ReturnType<typeof setInterval>;
  /** Partial line buffer — incomplete last line carried over between drainNewLines calls. */
  pendingPartialLine: string;
  /** Watcher health status — distinguishes registered-but-not-working from truly active. */
  status: WatcherStatus;
  /** CC session UUID — used to look up preset contextWindow for usage events. */
  ccSessionId?: string;
  /** Serializes poll/fs.watch/manual refresh work for this mutable state. */
  runningWork?: Promise<void>;
  /** Coalesces missed ticks/events into one follow-up poll after runningWork. */
  rerunWork?: boolean;
  /**
   * Waiting-for-file state. When `startWatchingFile` can't find the target
   * JSONL within its 120s fast-poll, it leaves a slow `setInterval` probe
   * running so that as soon as the user's first turn materialises the file,
   * the watcher activates. `stopWatching()` clears this timer.
   */
  pendingFilePath?: string;
  pendingProbeTimer?: ReturnType<typeof setInterval>;
  /**
   * File UUIDs this watcher has proven do NOT belong to it (a claim attempt
   * failed because another session already owns the file). Once a UUID lands
   * here it is permanently excluded from every future candidate check for the
   * lifetime of this watcher — otherwise a directory-scan/rotation poll can
   * flip-flop back onto the same contested file every tick.
   */
  excludedFileIds: Set<string>;
}

const watchers = new Map<string, WatcherState>();

function watcherControl(sessionName: string): WatcherControl {
  return {
    refresh: () => refreshTrackedSession(sessionName),
  };
}

/**
 * Persistent ownership registry: maps JSONL file UUID (from filename) → watcher sessionName.
 * Unlike claimedFiles, this is NOT released on rotation — once a UUID is known to belong
 * to a watcher, it stays registered until that watcher is stopped.  This prevents a
 * sub-session from grabbing the main session's file even if the main session rotates
 * (which would release the old claim in a transient-claim model).
 */
const ownedFileIds = new Map<string, string>(); // fileUuid → sessionName

function fileUuid(filePath: string): string {
  return basename(filePath, '.jsonl');
}

/** Register a file UUID as belonging to a watcher (called on activate).
 *  Never overwrites an existing DIFFERENT owner — ownership is only ever
 *  released explicitly (stopWatching), so a stale/misdirected caller can't
 *  steal a file a live session already owns. */
function registerOwnership(sessionName: string, filePath: string): void {
  const uuid = fileUuid(filePath);
  const existing = ownedFileIds.get(uuid);
  if (existing && existing !== sessionName) {
    logger.warn({ sessionName, existing, filePath }, 'jsonl-watcher: refusing to steal file ownership from another session');
    return;
  }
  ownedFileIds.set(uuid, sessionName);
}

/**
 * Reserve a Claude Code session transcript UUID as belonging to `sessionName`
 * without starting a jsonl-watcher for it. Claude-code-sdk (transport)
 * sessions still write a JSONL transcript to disk, but their events arrive
 * over the provider stream rather than by tailing that file — nothing else
 * ever calls `registerOwnership` for them. Without an explicit reservation,
 * another session's directory-scan/rotation logic sees an unclaimed file and
 * freely adopts it. Idempotent; never overwrites a different session's
 * existing reservation.
 */
export function reserveSessionFile(sessionName: string, ccSessionId: string): void {
  const existing = ownedFileIds.get(ccSessionId);
  if (existing && existing !== sessionName) {
    logger.warn({ sessionName, existing, ccSessionId }, 'jsonl-watcher: refusing to overwrite existing session-file reservation');
    return;
  }
  ownedFileIds.set(ccSessionId, sessionName);
}

/**
 * Move a transport session's transcript reservation when Claude rotates its
 * resume/session id.  The old UUID is released only when this session still
 * owns it; a conflicting owner is never disturbed.
 */
export function reassignSessionFile(sessionName: string, previousCcSessionId: string | undefined, nextCcSessionId: string): void {
  // Keep the old id argument in the API so callers document the transition.
  void previousCcSessionId;
  const next = nextCcSessionId.trim();
  if (!next) return;
  // Keep the retired UUID reserved by the same session until stopWatching.
  // A directory-scan watcher may otherwise adopt the still-present old
  // transcript before Claude creates the new file. releaseOwnership() clears
  // both retired and live reservations together.
  reserveSessionFile(sessionName, next);
}

/** Returns true if the file's UUID is owned by a DIFFERENT watcher. */
function isOwnedByOther(sessionName: string, filePath: string): boolean {
  const owner = ownedFileIds.get(fileUuid(filePath));
  return !!owner && owner !== sessionName;
}

/** Release all owned UUIDs for a watcher (called on stop). */
function releaseOwnership(sessionName: string): void {
  for (const [uuid, name] of ownedFileIds) {
    if (name === sessionName) ownedFileIds.delete(uuid);
  }
}

/** Which session has claimed each JSONL file path (prevents cross-session stealing). */
const claimedFiles = new Map<string, string>(); // filePath → sessionName

/** Manually claim a file for a session (prevents directory scan from stealing it).
 *  Refuses to overwrite a claim/ownership already held by a DIFFERENT session —
 *  the caller's own subsequent `canClaim` check (e.g. in `drainNewLines`) will
 *  then see the claim never actually transferred and back off. */
export function preClaimFile(sessionName: string, filePath: string): void {
  if (isOwnedByOther(sessionName, filePath)) return;
  const currentClaimant = claimedFiles.get(filePath);
  if (currentClaimant && currentClaimant !== sessionName) return;
  // Release any previous file claimed by this session
  for (const [fp, sn] of claimedFiles) {
    if (sn === sessionName) { claimedFiles.delete(fp); break; }
  }
  claimedFiles.set(filePath, sessionName);
  registerOwnership(sessionName, filePath);
}

function releaseFiles(sessionName: string): void {
  for (const [fp, sn] of claimedFiles) {
    if (sn === sessionName) claimedFiles.delete(fp);
  }
}

/** Returns true if filePath is unclaimed or already claimed by sessionName. */
function canClaim(sessionName: string, filePath: string): boolean {
  const owner = claimedFiles.get(filePath);
  if (owner && owner !== sessionName) return false;
  // Also reject if the UUID is owned by another watcher (persistent check)
  return !isOwnedByOther(sessionName, filePath);
}

function isTrackedClaudeFile(state: WatcherState, filePath: string): boolean {
  if (state.ccSessionId) return fileUuid(filePath) === state.ccSessionId;
  return true;
}

/**
 * Single choke point for "should this watcher adopt filePath?". Combines the
 * existing ccSessionId/ownership checks with permanent per-watcher exclusion:
 * once `canClaim` proves a file belongs to another session, its UUID is
 * recorded on `state.excludedFileIds` so this watcher never reconsiders it
 * again — closing the flip-flop where a directory scan or rotation poll
 * repeatedly grabs, loses, and re-grabs the same contested file.
 *
 * Never excludes `state.ccSessionId` itself — that's this watcher's OWN
 * designated file. A transient claim conflict on it must stay recoverable
 * (retried on the next poll), or a momentary race would permanently blind
 * the one session that's supposed to track that file.
 */
function canAdopt(sessionName: string, state: WatcherState, filePath: string): boolean {
  const uuid = fileUuid(filePath);
  if (state.excludedFileIds.has(uuid)) return false;
  if (!isTrackedClaudeFile(state, filePath)) return false;
  if (!canClaim(sessionName, filePath)) {
    if (uuid !== state.ccSessionId) state.excludedFileIds.add(uuid);
    return false;
  }
  return true;
}

// ── Public API ────────────────────────────────────────────────────────────────

const HISTORY_LINES = 500; // max lines to scan for recent assistant.text history

/**
 * Read the tail of a JSONL file and emit history events (text, thinking, tool.call, tool.result).
 */
export async function emitRecentHistory(sessionName: string, filePath: string): Promise<void> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, 'r');
    const { size } = await fh.stat();
    if (size === 0) return;

    // Read up to 256KB from the end of the file to cover recent history
    const readSize = Math.min(size, 256 * 1024);
    const buf = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await fh.read(buf, 0, readSize, size - readSize);
    if (bytesRead === 0) return;

    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    // Drop the first (possibly partial) line when reading mid-file
    const lines = chunk.split('\n');
    const startIdx = size > readSize ? 1 : 0; // skip partial first line

    // First pass: find the most recent usage data (scan all lines, not limited to HISTORY_LINES)
    let lastUsagePayload: Record<string, unknown> | null = null;
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      let raw: Record<string, unknown>;
      try { raw = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (raw['type'] === 'assistant') {
        const msg = raw['message'] as Record<string, unknown> | undefined;
        const usage = msg?.['usage'] as { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } | undefined;
        const model = msg?.['model'] as string | undefined;
        if (usage && typeof usage.input_tokens === 'number') {
          const presetCtx = resolveWatcherPresetContextWindow(sessionName, watchers.get(sessionName)?.ccSessionId);
          const contextWindow = resolveContextWindow(
            presetCtx,
            model,
            1_000_000,
            { preferExplicit: presetCtx !== undefined },
          );
          const contextWindowSource = presetCtx !== undefined && contextWindow === presetCtx
            ? USAGE_CONTEXT_WINDOW_SOURCES.PRESET
            : undefined;
          lastUsagePayload = {
            inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0),
            cacheTokens: usage.cache_read_input_tokens ?? 0,
            contextWindow,
            ...(contextWindowSource ? { contextWindowSource } : {}),
            ...(model ? { model } : {}),
          };
        }
      }
    }

    // Collect all parseable history entries with their raw line strings so
    // we can replay them through the shared parse core. Only the LAST N are
    // replayed — we want the most recent history, not the oldest within the
    // 256KB tail chunk.
    interface HistoryEntry { lineBytePos: number; rawLine: string; }
    const allEntries: HistoryEntry[] = [];

    let bytePos = size - readSize;
    for (let i = 0; i < startIdx; i++) {
      bytePos += Buffer.byteLength(lines[i], 'utf8') + 1;
    }

    for (let i = startIdx; i < lines.length; i++) {
      const lineBytePos = bytePos;
      bytePos += Buffer.byteLength(lines[i], 'utf8') + 1;

      const line = lines[i];
      if (!line.trim()) continue;
      let raw: Record<string, unknown>;
      try { raw = JSON.parse(line) as Record<string, unknown>; } catch { continue; }

      const msg = raw['message'] as Record<string, unknown> | undefined;
      const content = msg?.['content'];
      if (!(Array.isArray(content) || typeof content === 'string')) continue;
      allEntries.push({ lineBytePos, rawLine: line });
    }

    // Take last HISTORY_LINES entries and replay them through the shared parse
    // core. A scratch ParseContext keeps history's tool-call correlation state
    // isolated from the live watcher — no leakage into subsequent drains.
    const recentEntries = allEntries.slice(-HISTORY_LINES);
    const historyCtx = createParseContext();
    const presetContextWindow = resolveWatcherPresetContextWindow(sessionName, watchers.get(sessionName)?.ccSessionId);
    const { emits } = parseLinesInCtx(historyCtx, {
      sessionName,
      items: recentEntries.map((e) => ({ line: e.rawLine, lineByteOffset: e.lineBytePos })),
      ...(presetContextWindow !== undefined ? { presetContextWindow } : {}),
    });
    // History handles the usage snapshot separately below — drop per-line
    // usage events so we don't spam the context bar during replay.
    for (const em of emits) {
      if (em.type === 'usage.update') continue;
      const payload = em.type === 'ask.question'
        ? { ...em.payload, [TIMELINE_SUPPRESS_PUSH_FIELD]: true }
        : em.payload;
      timelineEmitter.emit(em.sessionName, em.type, payload, em.metadata);
    }

    // Emit the most recent usage snapshot so the context bar populates on load.
    // Round-2 audit (0699ea64-3e6 finding "5v2i100f #1" + brain A1): historical
    // replay used to generate a fresh eventId every daemon restart (default
    // `ts=Date.now()` in the emitter), inflating SUM(input_tokens) in
    // context_turn_usage on every restart. Pass a deterministic eventId
    // derived from the JSONL path + the usage payload so the partial UNIQUE
    // index swallows duplicates while still allowing the JSONL append (which
    // tolerates duplicates).
    if (lastUsagePayload) {
      const stableUsageEventId = createHash('sha1')
        .update(`${filePath}\0usage.update.final\0${JSON.stringify(lastUsagePayload)}`)
        .digest('hex')
        .slice(0, 24);
      timelineEmitter.emit(sessionName, 'usage.update', lastUsagePayload,
        { source: 'daemon', confidence: 'high', eventId: stableUsageEventId });
    }
  } catch {
    // best-effort
  } finally {
    if (fh) await fh.close().catch(() => { /* ignore */ });
  }
}

/**
 * Start watching Claude Code's JSONL transcript for a session.
 * Only new lines written after this call are emitted — no history replay.
 *
 * @param sessionName  tmux session name (e.g. "deck_myapp_brain")
 * @param workDir      absolute path to the project working directory
 */
/**
 * Shared: once a specific JSONL file is confirmed to exist, claim it,
 * and start polling + fs.watch for new content from the current end of file.
 * Called by both startWatching (found via dir scan) and startWatchingFile (known path).
 */
async function activateFile(sessionName: string, state: WatcherState, filePath: string): Promise<void> {
  preClaimFile(sessionName, filePath);
  registerOwnership(sessionName, filePath);
  state.pendingPartialLine = '';
  const prevPath = state.activeFile;
  if (prevPath !== filePath) {
    stopRegularFileWatch(state.fileWatch);
    state.activeFileIdentity = undefined;
  }
  const s = await statRegularFile(filePath);
  if (state.stopped) return;
  if (s) {
    state.activeFile = filePath;
    state.activeFileIdentity = { path: filePath, dev: s.dev, ino: s.ino };
    state.fileOffset = s.size;
    if (process.platform === 'darwin') {
      void ensureDarwinFileWatch(sessionName, state, filePath, s);
    }
  } else {
    stopRegularFileWatch(state.fileWatch);
    state.activeFile = filePath;
    state.activeFileIdentity = undefined;
    state.fileOffset = 0;
  }
}

export async function startWatching(sessionName: string, workDir: string, ccSessionId?: string): Promise<WatcherControl> {
  if (watchers.has(sessionName)) stopWatching(sessionName);

  const projectDir = claudeProjectDir(workDir);
  const state: WatcherState = {
    projectDir, activeFile: null, fileOffset: 0,
    abort: new AbortController(), stopped: false,
    fileWatch: {},
    pendingPartialLine: '', status: 'waiting_for_file',
    ccSessionId, excludedFileIds: new Set(),
  };
  watchers.set(sessionName, state);
  const control = watcherControl(sessionName);
  registerWatcherControl(sessionName, control);

  if (!ccSessionId) {
    logger.warn({ session: sessionName }, 'jsonl-watcher: falling back to directory scan (no ccSessionId)');
  }

  // Bind to the known Claude session transcript when possible.
  const preferred = ccSessionId
    ? scanForJsonlBySessionId(ccSessionId)
    : await findLatestJsonl(projectDir, (fp) => canAdopt(sessionName, state, fp));
  if (preferred && canAdopt(sessionName, state, preferred)) {
    await activateFile(sessionName, state, preferred);
    state.status = state.activeFileIdentity ? 'active' : 'degraded';
  } else {
    state.status = 'degraded';
  }

  // Poll every 2s (uses pollTick so it can re-acquire a file if the claim changes).
  // On Darwin, check rotation every tick because directory fs.watch is disabled (no FSEventStream).
  state.pollTimer = setInterval(() => {
    void runSerializedWatcherWork(sessionName, state, () => pollTick(sessionName, state, process.platform === 'darwin'));
  }, 2000);
  if (process.platform !== 'darwin') {
    void watchDir(sessionName, state);
  }
  return control;
}

/** Returns true if a JSONL watcher is registered for this session. */
export function isWatching(sessionName: string): boolean {
  return watchers.has(sessionName);
}

/** Returns the watcher's health status, or null if no watcher exists. */
export function watcherStatus(sessionName: string): WatcherStatus | null {
  return watchers.get(sessionName)?.status ?? null;
}

/** Stop watching and release all file handles for a session.
 *  Always releases claims/ownership for `sessionName`, even when no
 *  WatcherState exists — `reserveSessionFile` registers ownership for
 *  sessions (e.g. claude-code-sdk transports) that never call
 *  `startWatching`/`startWatchingFile`, so this is the only place their
 *  reservation ever gets released. */
export function stopWatching(sessionName: string): void {
  const state = watchers.get(sessionName);
  if (state) {
    state.stopped = true;
    state.status = 'stopped';
    state.abort.abort();
    stopRegularFileWatch(state.fileWatch);
    state.activeFileIdentity = undefined;
    if (state.pollTimer) clearInterval(state.pollTimer);
    // Clear the slow stat-probe that waits for a delayed JSONL file in the
    // pre-activation path. Left running, it would keep hitting `stat()` on
    // a path whose session has been torn down.
    if (state.pendingProbeTimer) clearInterval(state.pendingProbeTimer);
    watchers.delete(sessionName);
    unregisterWatcherControl(sessionName);
  }
  releaseFiles(sessionName);
  releaseOwnership(sessionName);
  // Drop per-session pending tool-call state in both the main-thread fallback
  // context and the worker (best-effort; worker call is async and unawaited).
  forgetSessionInCtx(mainParseCtx, sessionName);
  void jsonlParsePool.forgetSession(sessionName);
}

/**
 * Start watching a specific JSONL file (CC sub-sessions with known --session-id path).
 * Pre-claims the path immediately so the main session's watchDir can't steal it,
 * then polls until the file appears, replays history, and tails new content.
 * Supports rotation to newer files (CC creates new JSONL on context overflow).
 */
export async function startWatchingFile(sessionName: string, filePath: string, ccSessionId?: string): Promise<WatcherControl> {
  if (watchers.has(sessionName)) stopWatching(sessionName);

  // Pre-claim before file exists so the main session watcher cannot steal it.
  preClaimFile(sessionName, filePath);

  const state: WatcherState = {
    projectDir: dirname(filePath), activeFile: null, fileOffset: 0,
    abort: new AbortController(), stopped: false,
    fileWatch: {},
    pendingPartialLine: '', status: 'waiting_for_file',
    ccSessionId, excludedFileIds: new Set(),
  };
  watchers.set(sessionName, state);
  const control = watcherControl(sessionName);
  registerWatcherControl(sessionName, control);

  // Fast-poll the specific file for up to 120s (~1s interval). Matches the
  // common case where the file materialises within a minute or two of the
  // user starting the session.
  let appeared = false;
  for (let i = 0; i < 120 && !state.stopped; i++) {
    try {
      await stat(filePath);
      appeared = true;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  // If the file STILL isn't there after 120s, DO NOT clean up. CC only
  // creates the per-session JSONL on the first user turn, which can easily
  // be more than two minutes after the sub-session was restored from the
  // daemon's session store. The previous "clean up phantom watcher" branch
  // left the session permanently unwatched: Claude's assistant replies
  // landed on disk afterwards but nothing emitted them, so the chat UI
  // showed user messages with no response bubble.
  //
  // Instead, keep the watcher alive and switch to a slow stat-probe every
  // 10s. Activation happens as soon as the file appears (or the session is
  // stopped). The slow probe costs ~1 stat() per 10s — negligible.
  if (!appeared && !state.stopped) {
    logger.info(
      { sessionName, filePath },
      'jsonl-watcher: file not yet created after 120s fast-poll, switching to slow probe (kept alive)',
    );
    const started = Date.now();
    state.pendingFilePath = filePath;
    const slowProbe = setInterval(async () => {
      if (state.stopped) {
        clearInterval(slowProbe);
        return;
      }
      try {
        await stat(filePath);
      } catch {
        return;
      }
      clearInterval(slowProbe);
      if (state.stopped) return;
      logger.info(
        { sessionName, filePath, waitedMs: Date.now() - started },
        'jsonl-watcher: file appeared after slow probe, activating',
      );
      try {
        await activateFile(sessionName, state, filePath);
        state.status = state.activeFileIdentity ? 'active' : 'degraded';
        startDrainPoll(sessionName, state);
        void watchFile(sessionName, state, filePath);
      } catch (err) {
        logger.warn({ sessionName, filePath, err }, 'jsonl-watcher: failed to activate file after slow probe');
      }
    }, 10_000);
    // Hand the timer to watcher state so stopWatching() can clear it.
    state.pendingProbeTimer = slowProbe;
    return control;
  }

  if (state.stopped) {
    // Session was explicitly stopped while we were waiting — clean exit.
    state.status = 'stopped';
    watchers.delete(sessionName);
    releaseFiles(sessionName);
    return control;
  }

  await activateFile(sessionName, state, filePath);
  state.status = state.activeFileIdentity ? 'active' : 'degraded';
  startDrainPoll(sessionName, state);
  void watchFile(sessionName, state, filePath);
  return control;
}

/**
 * Start the standard drain + rotation-check poll loop for an active watcher.
 * Runs every 2s: drain new lines from the active file, and every 5th tick
 * (10s) scan the project dir for a newer JSONL that CC rotated into on
 * context overflow. fs.watch is the primary rotation trigger — this poll
 * is a fallback for platforms where fs.watch events are unreliable.
 *
 * Extracted so the slow-probe path in `startWatchingFile` can reuse the
 * identical startup sequence once the file finally appears, instead of
 * duplicating the body.
 */
function startDrainPoll(sessionName: string, state: WatcherState): void {
  if (state.pollTimer) return; // already running
  let pollCount = 0;
  state.pollTimer = setInterval(async () => {
    pollCount++;
    await runSerializedWatcherWork(sessionName, state, () => pollTick(sessionName, state, process.platform === 'darwin' || pollCount % 5 === 0));
  }, 2000);
}

async function maybeRotateToLatest(sessionName: string, state: WatcherState): Promise<void> {
  if (!state.activeFile) return;
  try {
    const latest = await findLatestJsonl(state.projectDir, (fp) => canAdopt(sessionName, state, fp));
    if (
      latest
      && latest !== state.activeFile
      && await isCandidateNewerRegularFile(latest, state.activeFile)
    ) {
      logger.info({ sessionName, oldFile: basename(state.activeFile), newFile: basename(latest) },
        'jsonl-watcher: newer file detected (poll fallback), switching (CC rotation)');
      await activateFile(sessionName, state, latest);
      state.status = state.activeFileIdentity ? 'active' : 'degraded';
    }
  } catch { /* ignore */ }
}

async function runSerializedWatcherWork(
  sessionName: string,
  state: WatcherState,
  work: () => Promise<void>,
): Promise<void> {
  if (state.runningWork) {
    state.rerunWork = true;
    await state.runningWork.catch(() => { /* already logged at call site */ });
    return;
  }

  state.runningWork = (async () => {
    try {
      await work();
      while (state.rerunWork && !state.stopped) {
        state.rerunWork = false;
        await pollTick(sessionName, state, true);
      }
    } finally {
      state.runningWork = undefined;
      state.rerunWork = false;
    }
  })();

  await state.runningWork;
}

function ensureDarwinFileWatch(
  sessionName: string,
  state: WatcherState,
  filePath: string,
  knownStat?: { dev: number; ino: number } | null,
): Promise<boolean> {
  return bindDarwinRegularFileWatch({
    binding: state.fileWatch,
    filePath,
    isStopped: () => state.stopped,
    isActivePath: (fp) => state.activeFile === fp,
    onChange: async () => {
      await runSerializedWatcherWork(sessionName, state, async () => {
        if (state.activeFile === filePath) {
          await drainNewLines(sessionName, state);
        }
      });
    },
    onError: (err) => {
      logger.warn({ sessionName, err }, 'jsonl-watcher: regular file watch error');
    },
    knownStat,
  });
}

async function watchFile(sessionName: string, state: WatcherState, filePath: string): Promise<void> {
  // On Darwin, ANY directory fs.watch(dir) triggers libuv uv__fsevents_init() and can block
  // close() synchronously in FSEventStreamStop(). Watch only the regular file (kqueue).
  if (process.platform === 'darwin') {
    await ensureDarwinFileWatch(sessionName, state, filePath);
    return;
  }
  try {
    const dir = dirname(filePath);
    const watcher = watch(dir, { persistent: false, signal: state.abort.signal });
    for await (const event of watcher as AsyncIterable<FileChangeInfo<string>>) {
      if (state.stopped) break;
      if (typeof event.filename !== 'string' || !event.filename.endsWith('.jsonl')) continue;

      const changedFile = join(dir, event.filename);

      await runSerializedWatcherWork(sessionName, state, async () => {
        if (changedFile === state.activeFile) {
          await drainNewLines(sessionName, state);
        } else if (canAdopt(sessionName, state, changedFile)) {
          // A different JSONL file is being written — CC may have rotated (context overflow).
          // Only switch if the new file is actually newer to avoid grabbing another session's file
          // whose claim was momentarily released (matches watchDir's checkNewer guard).
          const isNewer = await checkNewer(changedFile, state.activeFile);
          if (isNewer || !state.activeFile) {
            logger.info({ sessionName, oldFile: basename(state.activeFile ?? ''), newFile: event.filename },
              'jsonl-watcher: new file detected via fs.watch, switching (CC rotation)');
            try {
              await activateFile(sessionName, state, changedFile);
              state.status = 'active';
            } catch {
              logger.warn({ sessionName, file: changedFile }, 'jsonl-watcher: failed to switch to newer file');
            }
          }
        }
      });
    }
  } catch (err) {
    if (!state.stopped) {
      logger.warn({ sessionName, err }, 'jsonl-watcher: file watch error');
    }
  }
}

// ── Internal watcher logic ────────────────────────────────────────────────────

async function watchDir(sessionName: string, state: WatcherState): Promise<void> {
  // Never call fs.watch(dir) on Darwin (avoids libuv FSEventStreamStop stalls); pollTick handles discovery/rotation.
  if (process.platform === 'darwin') return;
  // Ensure the directory exists (Claude Code may not have created it yet)
  try {
    await stat(state.projectDir);
  } catch {
    // Dir doesn't exist yet — poll until it appears, up to 60s
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (state.stopped) return;
      try {
        await stat(state.projectDir);
        break;
      } catch {
        // keep waiting
      }
    }
    if (state.stopped) return;
  }

  try {
    const watcher = watch(state.projectDir, { persistent: false, signal: state.abort.signal });
    for await (const event of watcher as AsyncIterable<FileChangeInfo<string>>) {
      if (state.stopped) break;
      if (typeof event.filename !== 'string' || !event.filename.endsWith('.jsonl')) continue;

      const changedFile = join(state.projectDir, event.filename);

      // If a new file appeared that is newer than our active file, switch to it.
      // Skip if another session has already claimed it.
      await runSerializedWatcherWork(sessionName, state, async () => {
        if (changedFile !== state.activeFile) {
          if (!canAdopt(sessionName, state, changedFile)) return; // not ours, or claimed by another session
          const isNewer = await checkNewer(changedFile, state.activeFile);
          if (isNewer || !state.activeFile) {
            logger.debug({ sessionName, file: event.filename }, 'jsonl-watcher: switching to new JSONL file');
            // Use activateFile for consistent claim/history-replay/offset init
            state.pendingPartialLine = '';
            await activateFile(sessionName, state, changedFile);
            state.status = 'active';
          } else {
            return; // older file, ignore
          }
        }

        await drainNewLines(sessionName, state);
      });
    }
  } catch (err) {
    if (!state.stopped) {
      logger.warn({ sessionName, err }, 'jsonl-watcher: dir watch error');
    }
  }
}

/** Returns true if candidate is a newer regular file than current (or current is missing/non-regular). */
async function checkNewer(candidate: string, current: string | null): Promise<boolean> {
  return isCandidateNewerRegularFile(candidate, current);
}

/**
 * Poll tick for startWatching — drains new lines and re-acquires a file if activeFile was released.
 * Separate from drainNewLines so startWatchingFile's poll timer stays simple.
 */
async function pollTick(sessionName: string, state: WatcherState, checkRotation = false): Promise<void> {
  // If active file was stolen by another session, try to find a claimable replacement
  if (!state.activeFile) {
    try {
      const preferred = state.ccSessionId ? scanForJsonlBySessionId(state.ccSessionId) : null;
      if (preferred && canAdopt(sessionName, state, preferred)) {
        await activateFile(sessionName, state, preferred);
        state.status = state.activeFileIdentity ? 'active' : 'degraded';
      } else if (!state.ccSessionId) {
        const best = await findLatestJsonl(state.projectDir, (fp) => canAdopt(sessionName, state, fp));
        if (best) {
          await activateFile(sessionName, state, best);
          state.status = state.activeFileIdentity ? 'active' : 'degraded';
        }
      }
    } catch { /* ignore */ }
    if (!state.activeFile) {
      state.fileOffset = 0;
      state.pendingPartialLine = '';
      state.activeFileIdentity = undefined;
      stopRegularFileWatch(state.fileWatch);
      state.status = 'degraded';
    }
  }
  if (checkRotation) {
    await maybeRotateToLatest(sessionName, state);
  }
  await drainNewLines(sessionName, state);
}

/**
 * Force the registered watcher to immediately run its normal scan/drain cycle for
 * this session. Uses the watcher's existing state and claim rules; does not guess
 * other files by project.
 */
export async function refreshTrackedSession(sessionName: string): Promise<boolean> {
  const state = watchers.get(sessionName);
  if (!state || state.stopped) return false;
  await runSerializedWatcherWork(sessionName, state, () => pollTick(sessionName, state, true));
  return true;
}

/** Test-only: current owner of a file's UUID (via claim or ownership registry), or undefined. */
export function ownerForTests(filePath: string): string | undefined {
  return ownedFileIds.get(fileUuid(filePath));
}

/** Test-only: snapshot of a watcher's permanently-excluded file UUIDs (flip-flop protection). */
export function excludedFileIdsForTests(sessionName: string): string[] {
  return [...(watchers.get(sessionName)?.excludedFileIds ?? [])];
}

/** Test-only: the file this watcher currently considers active, or null. */
export function activeFileForTests(sessionName: string): string | null {
  return watchers.get(sessionName)?.activeFile ?? null;
}

/** Read any new lines from the active JSONL file since the last offset. */
async function drainNewLines(sessionName: string, state: WatcherState): Promise<void> {
  const targetPath = state.activeFile;
  if (!targetPath) {
    stopRegularFileWatch(state.fileWatch);
    state.activeFileIdentity = undefined;
    return;
  }

  // If another session has claimed our active file, release it so we can re-acquire our own.
  // Proven conflict — permanently exclude this UUID so a later poll can't flip back onto it.
  // Exception: never exclude this watcher's OWN ccSessionId file — a transient
  // conflict on it must stay retryable, not permanently blind this session.
  if (!canClaim(sessionName, targetPath)) {
    const uuid = fileUuid(targetPath);
    if (uuid !== state.ccSessionId) state.excludedFileIds.add(uuid);
    stopRegularFileWatch(state.fileWatch);
    state.activeFile = null;
    state.activeFileIdentity = undefined;
    state.fileOffset = 0;
    state.pendingPartialLine = '';
    return;
  }

  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(targetPath, 'r');
    const fileStat = await fh.stat();
    if (state.stopped || state.activeFile !== targetPath) return;
    if (!fileStat.isFile()) {
      stopRegularFileWatch(state.fileWatch);
      state.activeFileIdentity = undefined;
      state.fileOffset = 0;
      state.pendingPartialLine = '';
      state.status = 'degraded';
      return;
    }
    const nextIdentity: RegularFileIdentity = {
      path: targetPath,
      dev: Number(fileStat.dev),
      ino: Number(fileStat.ino),
    };
    if (state.activeFileIdentity && !sameRegularFileIdentity(state.activeFileIdentity, nextIdentity)) {
      // Same path replaced with a different inode/device: reset offset and partial buffer.
      state.fileOffset = 0;
      state.pendingPartialLine = '';
    }
    state.activeFileIdentity = nextIdentity;
    state.status = 'active';
    if (process.platform === 'darwin') {
      void ensureDarwinFileWatch(sessionName, state, targetPath, nextIdentity);
    }
    if (fileStat.size <= state.fileOffset) return;

    const readSize = Math.min(fileStat.size - state.fileOffset, JSONL_DRAIN_MAX_BYTES);
    const buf = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await fh.read(buf, 0, buf.length, state.fileOffset);
    if (bytesRead === 0) return;

    const chunkStartOffset = state.fileOffset;
    // Always advance fileOffset by what we read — pending partial is held in memory,
    // not re-read from the file.
    state.fileOffset += bytesRead;
    if (fileStat.size > state.fileOffset) {
      state.rerunWork = true;
    }

    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    // Prepend any partial line carried over from the previous drain
    const fullChunk = state.pendingPartialLine + chunk;
    const lines = fullChunk.split('\n');

    // The last element is either '' (if chunk ended with \n) or an incomplete line.
    // Only process complete lines; carry the rest over.
    state.pendingPartialLine = lines.pop()!;

    // Calculate byte offset for stable eventId generation.
    // The first line spans from where the previous pending partial began in the file.
    // pendingPartialLine bytes were already read in a prior drain, so we subtract them.
    const prevPendingByteLen = Buffer.byteLength(fullChunk.slice(0, fullChunk.length - chunk.length), 'utf8');
    let lineByteOffset = chunkStartOffset - prevPendingByteLen;

    // Batch complete lines and route to worker (if enabled) or parse on main.
    const items: ParseLineInput[] = [];
    for (const line of lines) {
      if (state.stopped) break;
      items.push({ line, lineByteOffset });
      lineByteOffset += Buffer.byteLength(line, 'utf8') + 1; // +1 for \n
    }
    if (items.length === 0) return;

    const presetContextWindow = resolveWatcherPresetContextWindow(sessionName, state.ccSessionId);
    const request = {
      sessionName,
      items,
      ...(state.ccSessionId ? { ccSessionId: state.ccSessionId } : {}),
      ...(presetContextWindow !== undefined ? { presetContextWindow } : {}),
    };

    let emits: EmitInstruction[] | null = null;
    if (isJsonlWorkerEnabled() && jsonlParsePool.isAvailable()) {
      const result = await jsonlParsePool.parseLines(request);
      if (result) emits = result.emits;
    }
    if (!emits) {
      // Main-thread fallback: either worker disabled, unavailable, or returned null.
      emits = parseLinesInCtx(mainParseCtx, request).emits;
    }
    for (const em of emits) {
      timelineEmitter.emit(em.sessionName, em.type, em.payload, em.metadata);
    }
  } catch (err) {
    if (isEnoentError(err) && state.activeFile === targetPath) {
      stopRegularFileWatch(state.fileWatch);
      state.activeFileIdentity = undefined;
      state.fileOffset = 0;
      state.pendingPartialLine = '';
      if (!state.stopped) state.status = 'degraded';
    }
    if (!state.stopped) {
      logger.debug({ sessionName, err }, 'jsonl-watcher: drain error');
    }
  } finally {
    if (fh) await fh.close().catch(() => { /* ignore */ });
  }
}
