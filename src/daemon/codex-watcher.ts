/**
 * Watches Codex JSONL rollout files for structured events.
 */

import { watch, readdir, stat, open, mkdir, writeFile } from 'fs/promises';
import { join, basename, dirname } from 'path';
import { homedir } from 'os';
import { execFileOffMain } from '../util/exec-helper.js';
import { timelineEmitter } from './timeline-emitter.js';
import { readProcessSharedMachineActivityEpoch } from './shared-machine-authority-context.js';
import { buildSessionBootstrapContextWithItems, buildCodexMemoryEntry } from './memory-inject.js';
import { recentSummaryFingerprintsFromItems } from '../context/summary-sync.js';
import { recordSyncedSummaryFingerprints } from '../context/summary-sync-history.js';
import { legacyInjectionDisabled } from '../context/shared-context-flags.js';
import logger from '../util/logger.js';
import { buildMemoryContextTimelinePayload } from './memory-context-timeline.js';
import * as sessionStoreModule from '../store/session-store.js';
import * as ccPresetsModule from './cc-presets.js';
import { getCodexHome, codexSessionDir, recentCodexSessionDirs, findCodexRolloutPathByUuid, extractCodexRolloutUuid } from '../util/codex-rollout-path.js';
import { resolveContextWindow } from '../util/model-context.js';
import { registerWatcherControl, unregisterWatcherControl, type WatcherControl } from './watcher-controls.js';
import { TIMELINE_SUPPRESS_PUSH_FIELD } from '../../shared/push-notifications.js';
import { USAGE_CONTEXT_WINDOW_SOURCES } from '../../shared/usage-context-window.js';
import { extractAskQuestionsFromToolInput } from '../../shared/ask-question-normalize.js';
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

// ── Codex SQLite helpers ────────────────────────────────────────────────────────

/** Find the Codex state SQLite path (state_N.sqlite, take the highest N). */
async function findCodexStateSqlite(): Promise<string | null> {
  const codexDir = join(homedir(), '.codex');
  let entries: string[];
  try { entries = await readdir(codexDir); } catch { return null; }
  const matches = entries.filter((e) => /^state_\d+\.sqlite$/.test(e)).sort();
  if (!matches.length) return null;
  return join(codexDir, matches[matches.length - 1]);
}

/** Upsert a row into Codex's `threads` SQLite table so `codex resume` can find it. */
async function upsertCodexThread(uuid: string, cwd: string, rolloutPath: string, cliVersion: string): Promise<void> {
  const dbPath = await findCodexStateSqlite();
  if (!dbPath) {
    logger.warn({ uuid }, 'codex-watcher: state SQLite not found, skipping thread upsert');
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  // Escape single quotes in values
  const esc = (s: string) => s.replace(/'/g, "''");
  const sql = [
    `INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, tokens_used, has_user_event, archived, cli_version)`,
    `VALUES ('${esc(uuid)}', '${esc(rolloutPath)}', ${now}, ${now}, 'cli', 'openai', '${esc(cwd)}', '', '{"type":"danger-full-access"}', 'on-request', 0, 0, 0, '${esc(cliVersion)}')`,
    `ON CONFLICT(id) DO UPDATE SET`,
    `  cwd = '${esc(cwd)}', model_provider = 'openai', source = 'cli',`,
    `  rollout_path = '${esc(rolloutPath)}', updated_at = ${now}, cli_version = '${esc(cliVersion)}';`,
  ].join(' ');
  await execFileOffMain('sqlite3', [dbPath, sql]);
  logger.info({ uuid, cwd }, 'codex-watcher: upserted thread into SQLite');
}

/** Get the installed codex CLI version (cached). */
let _codexVersion: string | null = null;
async function getCodexVersion(): Promise<string> {
  if (_codexVersion) return _codexVersion;
  try {
    const { stdout } = await execFileOffMain('codex', ['--version']);
    _codexVersion = stdout.trim().replace(/^codex-cli\s+/, '');
  } catch {
    _codexVersion = '0.113.0';
  }
  return _codexVersion;
}

// ── Path helpers ───────────────────────────────────────────────────────────────

// codexSessionDir / recentCodexSessionDirs / findCodexRolloutPathByUuid /
// extractCodexRolloutUuid live in ../util/codex-rollout-path.ts (shared with the
// codex-sdk transport). This file uses recentCodexSessionDirs() only for
// discovering FRESH files by mtime/cwd; id lookups go through the shared finder.

// ── JSONL matching ─────────────────────────────────────────────────────────────

export async function readCwd(filePath: string): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, 'r');
    const s = await fh.stat();
    if (!s.isFile()) return null;
    const buf = Buffer.allocUnsafe(4096);
    const { bytesRead } = await fh.read(buf, 0, 4096, 0);
    if (bytesRead === 0) return null;
    const snippet = buf.subarray(0, bytesRead).toString('utf8');
    if (!snippet.includes('"session_meta"')) return null;
    const m = /"cwd"\s*:\s*"([^"]+)"/.exec(snippet);
    return m ? m[1] : null;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function findLatestRollout(
  dir: string,
  workDir: string,
  excludeClaimed = true,
  sessionName?: string,
  requiredUuid?: string | null,
): Promise<string | null> {
  let entries: string[];
  try { entries = await readdir(dir); } catch { return null; }

  let latestPath: string | null = null;
  let latestMtime = -1;

  for (const name of entries) {
    if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
    const fpath = join(dir, name);
    if (excludeClaimed) {
      const owner = claimedFiles.get(fpath);
      if (owner && owner !== 'UNKNOWN') continue;
    }
    if (sessionName && isFileClaimedByOther(sessionName, fpath)) continue;
    if (requiredUuid) {
      const candidateUuid = extractUuidFromPath(fpath);
      if (candidateUuid !== requiredUuid) continue;
    }
    const cwd = await readCwd(fpath);
    if (!cwd || normalizePath(cwd) !== normalizePath(workDir)) continue;
    try {
      const s = await stat(fpath);
      if (!s.isFile()) continue;
      if (s.mtimeMs > latestMtime) {
        latestMtime = s.mtimeMs;
        latestPath = fpath;
      }
    } catch {
      continue;
    }
  }
  return latestPath;
}

async function findLatestMatchingRollout(sessionName: string, projectDir: string, currentUuid: string | null, currentPath: string | null): Promise<string | null> {
  let latestPath: string | null = null;
  let latestMtime = -1;
  const dirs = new Set<string>();
  if (currentPath) dirs.add(dirname(currentPath));
  for (const dir of recentCodexSessionDirs()) {
    dirs.add(dir);
  }
  for (const dir of dirs) {
    const found = await findLatestRollout(dir, projectDir, false, sessionName, currentUuid);
    if (!found || found === currentPath) continue;
    try {
      const s = await stat(found);
      if (!s.isFile()) continue;
      if (s.mtimeMs > latestMtime) {
        latestMtime = s.mtimeMs;
        latestPath = found;
      }
    } catch {}
  }
  return latestPath;
}

function normalizePath(p: string): string {
  const normalized = p
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

// ── JSONL parsing ──────────────────────────────────────────────────────────────

const finalAnswerBuffers = new Map<string, { text: string; timer: ReturnType<typeof setTimeout> }>();
const sessionStates = new Map<string, 'running' | 'idle'>();
const historyReplaySessions = new Set<string>();
const askQuestionCallIdsBySession = new Map<string, Set<string>>();
const ASK_QUESTION_CALL_IDS_LIMIT = 200;
const FINAL_ANSWER_DEBOUNCE_MS = 600;

function rememberAskQuestionCallId(sessionName: string, callId: string): void {
  if (!callId) return;
  let ids = askQuestionCallIdsBySession.get(sessionName);
  if (!ids) {
    ids = new Set();
    askQuestionCallIdsBySession.set(sessionName, ids);
  }
  ids.add(callId);
  if (ids.size > ASK_QUESTION_CALL_IDS_LIMIT) {
    const oldest = ids.values().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
}

function consumeAskQuestionCallId(sessionName: string, callId: string): boolean {
  if (!callId) return false;
  const ids = askQuestionCallIdsBySession.get(sessionName);
  if (!ids) return false;
  const matched = ids.delete(callId);
  if (ids.size === 0) askQuestionCallIdsBySession.delete(sessionName);
  return matched;
}

function flushFinalAnswer(sessionName: string): void {
  const buf = finalAnswerBuffers.get(sessionName);
  if (!buf) return;
  finalAnswerBuffers.delete(sessionName);
  const watcher = watchers.get(sessionName);
  if (watcher) watcher.turnHadAssistantText = true;
  timelineEmitter.emit(sessionName, 'assistant.text', { text: buf.text, streaming: false }, { source: 'daemon', confidence: 'high' });
}

function emitSessionState(
  sessionName: string,
  state: 'running' | 'idle',
  capturedIdleEpoch?: number | null,
): void {
  const prev = sessionStates.get(sessionName);
  if (prev === state) return;
  if (state === 'idle') {
    const expectedEpoch = capturedIdleEpoch !== undefined
      ? capturedIdleEpoch
      : readProcessSharedMachineActivityEpoch(sessionName);
    if (readProcessSharedMachineActivityEpoch(sessionName) !== expectedEpoch) {
      return;
    }
    sessionStates.set(sessionName, 'idle');
    timelineEmitter.emit(sessionName, 'session.state', {
      state: 'idle',
      ...(historyReplaySessions.has(sessionName) ? { [TIMELINE_SUPPRESS_PUSH_FIELD]: true } : {}),
    }, { source: 'daemon', confidence: 'high', activityEpoch: expectedEpoch });
    updateSessionStateIfPresent(sessionName, 'idle');
    return;
  }
  sessionStates.set(sessionName, 'running');
  if (prev !== 'running') {
    const watcher = watchers.get(sessionName);
    if (watcher) {
      watcher.turnHadAssistantText = false;
      watcher.noTextRetrackAttempted = false;
    }
  }
  timelineEmitter.emit(sessionName, 'session.state', {
    state: 'running',
    ...(historyReplaySessions.has(sessionName) ? { [TIMELINE_SUPPRESS_PUSH_FIELD]: true } : {}),
  }, { source: 'daemon', confidence: 'high' });
  updateSessionStateIfPresent(sessionName, 'running');
}

function readOptionalExport<T>(mod: object, key: string): T | undefined {
  // Guard with Object.keys so partial vi.mock() factories never trip Vitest's missing-export Proxy trap.
  return Object.keys(mod).includes(key) ? ((mod as Record<string, unknown>)[key] as T | undefined) : undefined;
}

function updateSessionStateIfPresent(sessionName: string, state: 'idle' | 'running'): void {
  readOptionalExport<typeof sessionStoreModule.updateSessionState>(
    sessionStoreModule,
    'updateSessionState',
  )?.(sessionName, state);
}

function resolveCodexWatcherPresetContextWindow(sessionName: string): number | undefined {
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
  const cached = getCached?.(session.ccPreset);
  if (typeof cached === 'number' && Number.isFinite(cached) && cached > 0) return cached;
  const persisted = session.presetContextWindow;
  return typeof persisted === 'number' && Number.isFinite(persisted) && persisted > 0 ? persisted : undefined;
}

export function resetParseStateForTests(): void {
  for (const { timer } of finalAnswerBuffers.values()) clearTimeout(timer);
  finalAnswerBuffers.clear();
  sessionStates.clear();
  askQuestionCallIdsBySession.clear();
}

export function parseLine(sessionName: string, line: string, model?: string): void {
  if (!line.trim()) return;
  let raw: any;
  try { raw = JSON.parse(line); } catch { return; }

  // Extract original timestamp from JSONL entry (Codex writes ISO timestamp on each line)
  const lineTs = raw.timestamp ? new Date(raw.timestamp).getTime() : undefined;
  const ts = lineTs && isFinite(lineTs) ? lineTs : undefined;

  if (raw.type === 'response_item') {
    const pl = raw.payload;
    if (!pl) return;
    if (pl.type === 'function_call') {
      emitSessionState(sessionName, 'running');
      const name = String(pl.name ?? 'tool');
      if (name === 'request_user_input') {
        const questions = extractAskQuestionsFromToolInput(pl.arguments);
        if (questions.length > 0) {
          const callId = pl.call_id !== undefined && pl.call_id !== null
            ? String(pl.call_id)
            : pl.id !== undefined && pl.id !== null
              ? String(pl.id)
              : '';
          rememberAskQuestionCallId(sessionName, callId);
          timelineEmitter.emit(sessionName, 'ask.question', {
            toolUseId: callId,
            questions,
            ...(historyReplaySessions.has(sessionName) ? { [TIMELINE_SUPPRESS_PUSH_FIELD]: true } : {}),
          }, { source: 'daemon', confidence: 'high', ...(ts ? { ts } : {}) });
          return;
        }
      }
      let input = pl.arguments ?? '';
      try {
        const args = JSON.parse(pl.arguments ?? '{}');
        const summary = args.cmd ?? args.command ?? args.path ?? args.query ?? args.input;
        if (summary !== undefined) input = String(summary);
      } catch {}
      timelineEmitter.emit(sessionName, 'tool.call', { tool: name, ...(input ? { input } : {}) }, { source: 'daemon', confidence: 'high', ...(ts ? { ts } : {}) });
    } else if (pl.type === 'function_call_output') {
      const callId = pl.call_id !== undefined && pl.call_id !== null ? String(pl.call_id) : '';
      if (consumeAskQuestionCallId(sessionName, callId)) {
        return;
      }
      const errMsg = pl.error;
      const output = !errMsg && typeof pl.output === 'string' && pl.output.trim()
        ? pl.output
        : undefined;
      timelineEmitter.emit(sessionName, 'tool.result', { ...(errMsg ? { error: errMsg } : {}), ...(output ? { output } : {}) }, { source: 'daemon', confidence: 'high', ...(ts ? { ts } : {}) });
    } else if (pl.type === 'reasoning') {
      emitSessionState(sessionName, 'running');
      // Codex reasoning — content is encrypted, emit empty thinking event to show activity
      timelineEmitter.emit(sessionName, 'assistant.thinking', { text: '' }, { source: 'daemon', confidence: 'high', ...(ts ? { ts } : {}) });
    } else if (pl.type === 'custom_tool_call') {
      emitSessionState(sessionName, 'running');
      const name = String(pl.name ?? 'tool');
      const input = typeof pl.input === 'string' ? pl.input : '';
      timelineEmitter.emit(sessionName, 'tool.call', { tool: name, ...(input ? { input } : {}) }, { source: 'daemon', confidence: 'high', ...(ts ? { ts } : {}) });
    } else if (pl.type === 'custom_tool_call_output') {
      let error: string | undefined;
      let output: string | undefined;
      try {
        const out = JSON.parse(pl.output ?? '{}');
        if (out.metadata?.exit_code && out.metadata.exit_code !== 0) error = `exit ${out.metadata.exit_code}`;
        const text = typeof out.output === 'string' ? out.output : '';
        if (!error && text.trim()) output = text;
      } catch {}
      timelineEmitter.emit(sessionName, 'tool.result', { ...(error ? { error } : {}), ...(output ? { output } : {}) }, { source: 'daemon', confidence: 'high', ...(ts ? { ts } : {}) });
    } else if (pl.type === 'web_search_call') {
      emitSessionState(sessionName, 'running');
      const action = pl.action;
      const actionType = action?.type ?? 'search';
      const query = action?.query ?? action?.url ?? '';
      timelineEmitter.emit(sessionName, 'tool.call', { tool: `web_${actionType}`, ...(query ? { input: String(query) } : {}) }, { source: 'daemon', confidence: 'high', ...(ts ? { ts } : {}) });
    }
    return;
  }

  if (raw.type !== 'event_msg') return;
  const pl = raw.payload;
  if (!pl) return;

  if (pl.type === 'token_count') {
    const total = pl.info?.total_token_usage;
    const last = pl.info?.last_token_usage;
    // Codex CLI reports `last_token_usage` for the current prompt/window and
    // `total_token_usage` as cumulative billing/thread usage. The UI ctx meter
    // must match Codex CLI's live window occupancy, so prefer `last`; `total`
    // is only a compatibility fallback when old payloads omit `last`.
    const usage = last ?? total;
    if (usage && typeof usage.input_tokens === 'number') {
      const cachedInput = typeof usage.cached_input_tokens === 'number' ? usage.cached_input_tokens : 0;
      const modelContextWindow = typeof pl.info?.model_context_window === 'number' && Number.isFinite(pl.info.model_context_window) && pl.info.model_context_window > 0
        ? pl.info.model_context_window
        : undefined;
      const presetContextWindow = resolveCodexWatcherPresetContextWindow(sessionName);
      const explicitWindow = presetContextWindow ?? modelContextWindow;
      const contextWindow = resolveContextWindow(
        explicitWindow,
        model,
        1_000_000,
        { preferExplicit: explicitWindow !== undefined },
      );
      const contextWindowSource = presetContextWindow !== undefined && contextWindow === presetContextWindow
        ? USAGE_CONTEXT_WINDOW_SOURCES.PRESET
        : (modelContextWindow !== undefined && contextWindow === modelContextWindow
          ? USAGE_CONTEXT_WINDOW_SOURCES.PROVIDER
          : undefined);
      timelineEmitter.emit(sessionName, 'usage.update', {
        inputTokens: Math.max(0, usage.input_tokens - cachedInput),
        cacheTokens: cachedInput,
        outputTokens: usage.output_tokens ?? 0,
        contextWindow,
        ...(contextWindowSource ? { contextWindowSource } : {}),
        ...(model ? { model } : {}),
      }, { source: 'daemon', confidence: 'high', ...(ts ? { ts } : {}) });
    }
  } else if (pl.type === 'task_started') {
    emitSessionState(sessionName, 'running');
  } else if (pl.type === 'task_complete') {
    const watcher = watchers.get(sessionName);
    const completionEpoch = readProcessSharedMachineActivityEpoch(sessionName);
    if (watcher && !watcher.turnHadAssistantText && !watcher.noTextRetrackAttempted) {
      watcher.noTextRetrackAttempted = true;
      void finalizeIdleAfterRefresh(sessionName, completionEpoch);
      return;
    }
    flushFinalAnswer(sessionName);
    emitSessionState(sessionName, 'idle', completionEpoch);
  } else if (pl.type === 'user_message') {
    flushFinalAnswer(sessionName);
    if (pl.message?.trim()) timelineEmitter.emit(sessionName, 'user.message', { text: pl.message }, { source: 'daemon', confidence: 'high', ...(ts ? { ts } : {}) });
  } else if (pl.type === 'agent_message') {
    const text = pl.message;
    if (!text?.trim()) return;
    if (pl.phase === 'final_answer') {
      emitSessionState(sessionName, 'running');
      const existing = finalAnswerBuffers.get(sessionName);
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => flushFinalAnswer(sessionName), FINAL_ANSWER_DEBOUNCE_MS);
      finalAnswerBuffers.set(sessionName, { text, timer });
    } else if (pl.phase === 'commentary') {
      emitSessionState(sessionName, 'running');
      const watcher = watchers.get(sessionName);
      if (watcher) watcher.turnHadAssistantText = true;
      timelineEmitter.emit(sessionName, 'assistant.thinking', { text }, { source: 'daemon', confidence: 'high', ...(ts ? { ts } : {}) });
    }
  }
}

// ── History replay ─────────────────────────────────────────────────────────────

async function emitRecentHistory(sessionName: string, filePath: string, model?: string): Promise<void> {
  let fh: any = null;
  try {
    fh = await open(filePath, 'r');
    const { size } = await fh.stat();
    if (size === 0) return;
    const readSize = Math.min(size, 256 * 1024);
    const buf = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await fh.read(buf, 0, readSize, size - readSize);
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    const lines = chunk.split('\n');
    const startIdx = size > readSize ? 1 : 0;

    historyReplaySessions.add(sessionName);
    try {
      for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        parseLine(sessionName, line, model); // Simplified for this restoration fix
      }
    } finally {
      historyReplaySessions.delete(sessionName);
    }
  } catch {} finally { if (fh) await fh.close().catch(() => {}); }
}

// ── Per-session watcher state ──────────────────────────────────────────────────

interface WatcherState {
  workDir: string;
  projectDir: string;
  activeFile: string | null;
  fileOffset: number;
  pendingPartialLine?: string;
  abort: AbortController;
  stopped: boolean;
  /** Per-active-file kqueue watcher used on Darwin (avoids directory FSEventStreamStop stalls). */
  fileWatch: RegularFileWatchBinding;
  /** Last observed regular-file identity (`path`, `dev`, `ino`) for replacement/recovery detection. */
  activeFileIdentity?: RegularFileIdentity;
  pollTimer?: ReturnType<typeof setInterval>;
  model?: string;
  _lastRotationCheck?: number;
  turnHadAssistantText?: boolean;
  noTextRetrackAttempted?: boolean;
  runningWork?: Promise<boolean>;
  rerunWork?: boolean;
  /**
   * Slow stat-probe kept alive by `startWatchingById` when the rollout
   * file doesn't materialise in the initial 30s fast window. Cleared by
   * `stopWatching()` or when the probe finds and activates the file.
   */
  pendingProbeTimer?: ReturnType<typeof setInterval>;
}

const watchers = new Map<string, WatcherState>();
const CODEX_DRAIN_MAX_BYTES = 1024 * 1024;

function watcherControl(sessionName: string): WatcherControl {
  return {
    refresh: () => refreshTrackedSession(sessionName),
  };
}
const claimedFiles = new Map<string, string>(); // filePath → sessionName

export function preClaimFile(sessionName: string, filePath: string): void {
  for (const [fp, sn] of claimedFiles) { if (sn === sessionName) { claimedFiles.delete(fp); break; } }
  claimedFiles.set(filePath, sessionName);
}

export function isFileClaimedByOther(sessionName: string, filePath: string): boolean {
  const owner = claimedFiles.get(filePath);
  return !!(owner && owner !== sessionName && owner !== 'UNKNOWN');
}

export function extractUuidFromPath(p: string): string | null {
  return extractCodexRolloutUuid(p);
}

/**
 * Wait for a new rollout file to appear for the given workDir after launchTime.
 * Returns the UUID extracted from the filename, or null if not found within timeout.
 */
export async function extractNewRolloutUuid(workDir: string, launchTime: number, timeoutMs = 5000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const dir of recentCodexSessionDirs()) {
      let entries: string[];
      try { entries = await readdir(dir); } catch { continue; }
      for (const name of entries) {
        if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
        const fpath = join(dir, name);
        try {
          const s = await stat(fpath);
          if (!s.isFile() || s.mtimeMs < launchTime) continue;
        } catch { continue; }
        const cwd = await readCwd(fpath);
        if (cwd && normalizePath(cwd) === normalizePath(workDir)) {
          const uuid = extractUuidFromPath(fpath);
          if (uuid) return uuid;
        }
      }
    }
    await new Promise(r => setTimeout(r, 200));
  }
  return null;
}

/** Locate the rollout file for a codex thread uuid (any age). Delegates to the
 *  shared window/timezone-robust resolver so the CLI watcher and the codex-sdk
 *  transport share one correct implementation. */
export function findRolloutPathByUuid(uuid: string): Promise<string | null> {
  return findCodexRolloutPathByUuid(uuid);
}

/**
 * Ensure a rollout file exists for the given UUID.
 * If one already exists, returns its path. Otherwise creates a minimal
 * session_meta file so `codex resume <uuid>` can find and use it.
 */
export async function ensureSessionFile(uuid: string, cwd: string, sessionName?: string): Promise<string> {
  const existing = await findRolloutPathByUuid(uuid);
  if (existing) return existing;

  const now = new Date();
  const dir = codexSessionDir(getCodexHome(), now);
  await mkdir(dir, { recursive: true });

  const pad = (n: number) => String(n).padStart(2, '0');
  const ts = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}T${pad(now.getUTCHours())}-${pad(now.getUTCMinutes())}-${pad(now.getUTCSeconds())}`;
  const filePath = join(dir, `rollout-${ts}-${uuid}.jsonl`);

  const isoNow = now.toISOString();
  const cliVersion = await getCodexVersion();

  // session_meta must include source, model_provider, cli_version for `codex resume` to succeed.
  const meta = JSON.stringify({
    timestamp: isoNow,
    type: 'session_meta',
    payload: {
      id: uuid,
      timestamp: isoNow,
      cwd,
      originator: 'codex_cli_rs',
      cli_version: cliVersion,
      source: 'cli',
      model_provider: 'openai',
      base_instructions: { text: '' },
    },
  });

  // Inject project memory so the agent starts with project context loaded.
  // Also required: `codex resume` needs at least one entry beyond session_meta.
  const bootstrap = legacyInjectionDisabled()
    ? { text: 'Shared context bootstrap deferred to runtime assembly.', items: [] }
    : await buildSessionBootstrapContextWithItems(cwd, basename(cwd));
  const memory = bootstrap.text;
  const lines = [meta, buildCodexMemoryEntry(memory, isoNow)];

  await writeFile(filePath, lines.join('\n') + '\n', 'utf8');
  logger.info({ uuid, filePath, hasMemory: !!memory }, 'codex-watcher: created bootstrapped session file');

  if (sessionName && !legacyInjectionDisabled()) {
    const items = bootstrap.items;
    recordSyncedSummaryFingerprints(sessionName, recentSummaryFingerprintsFromItems(items));
    const payload = buildMemoryContextTimelinePayload(undefined, items, 'startup');
    if (payload) {
      timelineEmitter.emit(sessionName, 'memory.context', payload, { source: 'daemon', confidence: 'high' });
    }
  }

  // Upsert into Codex's SQLite threads table so `codex resume <uuid>` finds proper metadata.
  await upsertCodexThread(uuid, cwd, filePath, cliVersion).catch((e) =>
    logger.warn({ err: e, uuid }, 'codex-watcher: SQLite thread upsert failed (non-fatal)'),
  );

  return filePath;
}

// ── Public API ─────────────────────────────────────────────────────────────────

export async function startWatching(sessionName: string, workDir: string, model?: string): Promise<WatcherControl> {
  if (watchers.has(sessionName)) stopWatching(sessionName);
  const state: WatcherState = {
    workDir,
    projectDir: workDir,
    activeFile: null,
    fileOffset: 0,
    abort: new AbortController(),
    stopped: false,
    fileWatch: {},
    model,
  };
  watchers.set(sessionName, state);
  const control = watcherControl(sessionName);
  registerWatcherControl(sessionName, control);
  startPoll(sessionName, state);
  if (process.platform !== 'darwin') {
    void watchDir(sessionName, state, state.workDir || codexSessionDir(getCodexHome(), new Date()));
  }
  void (async () => {
    for (const dir of recentCodexSessionDirs()) {
      if (state.stopped || state.activeFile) return;
      const found = await findLatestRollout(dir, workDir);
      if (!found || state.stopped || state.activeFile) continue;
      const s = await statRegularFile(found);
      if (!s || state.stopped || state.activeFile) continue;
      state.activeFile = found;
      state.activeFileIdentity = { path: found, dev: s.dev, ino: s.ino };
      state.fileOffset = s.size;
      claimedFiles.set(found, sessionName);
      if (process.platform === 'darwin') void ensureDarwinFileWatch(sessionName, state, found, s);
      await emitRecentHistory(sessionName, found, model);
      return;
    }
  })().catch((err) => {
    logger.debug({ err, sessionName, workDir }, 'codex-watcher: initial rollout scan failed');
  });
  return control;
}

export async function startWatchingSpecificFile(sessionName: string, filePath: string, model?: string): Promise<WatcherControl> {
  if (watchers.has(sessionName)) stopWatching(sessionName);
  const s = await statRegularFile(filePath);
  const size = s ? s.size : 0;
  const dir = dirname(filePath);
  const projectDir = (s ? await readCwd(filePath) : null) ?? dir;
  const state: WatcherState = {
    workDir: dir,
    projectDir,
    activeFile: filePath,
    activeFileIdentity: s ? { path: filePath, dev: s.dev, ino: s.ino } : undefined,
    fileOffset: size,
    abort: new AbortController(),
    stopped: false,
    fileWatch: {},
    model,
  };
  watchers.set(sessionName, state);
  const control = watcherControl(sessionName);
  registerWatcherControl(sessionName, control);
  claimedFiles.set(filePath, sessionName);
  startPoll(sessionName, state);
  if (process.platform === 'darwin') {
    if (s) void ensureDarwinFileWatch(sessionName, state, filePath, s);
  } else {
    void watchDir(sessionName, state, dir);
  }
  return control;
}

export async function startWatchingById(sessionName: string, uuid: string, model?: string): Promise<WatcherControl> {
  if (watchers.has(sessionName)) stopWatching(sessionName);
  const state: WatcherState = {
    workDir: '',
    projectDir: '',
    activeFile: null,
    fileOffset: 0,
    abort: new AbortController(),
    stopped: false,
    fileWatch: {},
    model,
  };
  watchers.set(sessionName, state);
  const control = watcherControl(sessionName);
  registerWatcherControl(sessionName, control);

  // Helper: one pass over the recent-session dirs looking for a file whose
  // name contains the target uuid. Returns true when activation succeeds.
  const tryActivate = async (): Promise<boolean> => {
    for (const dir of recentCodexSessionDirs()) {
      try {
        const entries = await readdir(dir);
        for (const match of entries) {
          if (!match.includes(uuid)) continue;
          const found = join(dir, match);
          const initialStat = await statRegularFile(found);
          if (!initialStat) continue;
          if (state.stopped) return false;
          state.activeFile = found;
          state.activeFileIdentity = { path: found, dev: initialStat.dev, ino: initialStat.ino };
          state.workDir = dir;
          state.projectDir = (await readCwd(found)) ?? state.projectDir;
          claimedFiles.set(found, sessionName);
          await emitRecentHistory(sessionName, found, model);
          const s2 = await statRegularFile(found);
          if (s2) {
            state.activeFileIdentity = { path: found, dev: s2.dev, ino: s2.ino };
            state.fileOffset = s2.size;
          } else {
            state.activeFileIdentity = undefined;
            state.fileOffset = 0;
          }
          startPoll(sessionName, state);
          if (process.platform === 'darwin') {
            if (s2) void ensureDarwinFileWatch(sessionName, state, found, s2);
          } else {
            void watchDir(sessionName, state, dir);
          }
          return true;
        }
      } catch {}
    }
    return false;
  };

  // Fast attempt: 60 × 500ms = 30s total, matching Codex's typical
  // file-materialisation latency when the user is already active.
  for (let i = 0; i < 60 && !state.stopped; i++) {
    if (await tryActivate()) return control;
    await new Promise((r) => setTimeout(r, 500));
  }

  // File didn't appear in the fast window. Previously this function returned
  // here, leaving the `WatcherState` orphaned in the map with no timer and
  // no activeFile — so when Codex finally wrote the rollout, nothing tailed
  // it and the sub-session showed user input with no assistant reply in the
  // chat UI. Fall through to a slow probe (every 10s) that keeps trying
  // until the file appears or the session is explicitly stopped.
  if (!state.stopped) {
    logger.info(
      { sessionName, uuid },
      'codex-watcher: rollout file not found after fast poll, switching to slow probe (kept alive)',
    );
    const started = Date.now();
    const slowProbe = setInterval(async () => {
      if (state.stopped) {
        clearInterval(slowProbe);
        state.pendingProbeTimer = undefined;
        return;
      }
      try {
        if (await tryActivate()) {
          clearInterval(slowProbe);
          state.pendingProbeTimer = undefined;
          logger.info(
            { sessionName, uuid, waitedMs: Date.now() - started },
            'codex-watcher: rollout file appeared after slow probe, activated',
          );
        }
      } catch (err) {
        logger.debug({ sessionName, uuid, err }, 'codex-watcher: slow-probe tryActivate threw');
      }
    }, 10_000);
    state.pendingProbeTimer = slowProbe;
  }

  return control;
}


function startPoll(sessionName: string, state: WatcherState) {
  state.pollTimer = setInterval(() => {
    void refreshTrackedSession(sessionName);
  }, 2000);
}

export function stopWatching(sessionName: string): void {
  const state = watchers.get(sessionName);
  if (!state) return;
  state.stopped = true; state.abort.abort();
  stopRegularFileWatch(state.fileWatch);
  state.activeFileIdentity = undefined;
  if (state.pollTimer) clearInterval(state.pollTimer);
  // Clear any pre-activation slow-probe left behind by `startWatchingById`
  // that was still waiting on a missing rollout file. Without this, the
  // probe keeps hitting readdir() forever after the session is gone.
  if (state.pendingProbeTimer) clearInterval(state.pendingProbeTimer);
  watchers.delete(sessionName);
  unregisterWatcherControl(sessionName);
  sessionStates.delete(sessionName);
  askQuestionCallIdsBySession.delete(sessionName);
  const finalAnswer = finalAnswerBuffers.get(sessionName);
  if (finalAnswer) {
    clearTimeout(finalAnswer.timer);
    finalAnswerBuffers.delete(sessionName);
  }
  for (const [fp, sn] of claimedFiles) { if (sn === sessionName) claimedFiles.delete(fp); }
}

export function isWatching(sessionName: string): boolean { return watchers.has(sessionName); }

/**
 * Force the registered watcher to immediately run its existing drain/rotation logic
 * for this session. Uses the watcher's bound rollout/session identity only.
 */
async function runSerializedCodexWork(
  sessionName: string,
  state: WatcherState,
  work: () => Promise<boolean>,
  options: { coalesce?: boolean } = {},
): Promise<boolean> {
  const coalesce = options.coalesce ?? true;

  if (coalesce) {
    if (state.runningWork) {
      state.rerunWork = true;
      await state.runningWork.catch(() => false);
      return !state.stopped;
    }
  } else {
    while (state.runningWork) {
      await state.runningWork.catch(() => false);
      if (state.stopped) return false;
    }
    if (state.stopped) return false;
  }

  state.runningWork = (async () => {
    let result = await work();
    while (state.rerunWork && !state.stopped) {
      state.rerunWork = false;
      const rerunResult = await refreshTrackedSessionInner(sessionName, state).catch(() => false);
      if (coalesce) result = rerunResult || result;
    }
    return result;
  })().finally(() => {
    state.runningWork = undefined;
    state.rerunWork = false;
  });

  return await state.runningWork;
}

export async function refreshTrackedSession(sessionName: string): Promise<boolean> {
  const state = watchers.get(sessionName);
  if (!state || state.stopped) return false;
  return await runSerializedCodexWork(sessionName, state, () => refreshTrackedSessionInner(sessionName, state));
}

async function refreshTrackedSessionInner(sessionName: string, state: WatcherState): Promise<boolean> {
  await drainNewLines(sessionName, state);
  state._lastRotationCheck = Date.now();
  const uuid = state.activeFile ? extractUuidFromPath(state.activeFile) : null;
  const latestPath = state.projectDir
    ? await findLatestMatchingRollout(sessionName, state.projectDir, uuid, state.activeFile)
    : null;
  if (latestPath && await checkNewer(latestPath, state.activeFile)) {
    if (state.activeFile) claimedFiles.delete(state.activeFile);
    stopRegularFileWatch(state.fileWatch);
    const prevDir = state.workDir;
    const newDir = dirname(latestPath);
    state.activeFile = latestPath;
    state.activeFileIdentity = undefined;
    state.workDir = newDir;
    state.fileOffset = 0;
    state.pendingPartialLine = '';
    claimedFiles.set(latestPath, sessionName);
    if (process.platform !== 'darwin' && newDir !== prevDir) {
      void watchDir(sessionName, state, newDir);
    }
  } else if (uuid) {
    for (const dir of recentCodexSessionDirs()) {
      if (dir === state.workDir) continue;
      try {
        const entries = await readdir(dir);
        let switched = false;
        for (const match of entries) {
          if (!match.includes(uuid)) continue;
          const newPath = join(dir, match);
          if (isFileClaimedByOther(sessionName, newPath)) continue;
          if (await checkNewer(newPath, state.activeFile)) {
            if (state.activeFile) claimedFiles.delete(state.activeFile);
            stopRegularFileWatch(state.fileWatch);
            state.activeFile = newPath;
            state.activeFileIdentity = undefined;
            state.workDir = dir;
            state.fileOffset = 0;
            state.pendingPartialLine = '';
            claimedFiles.set(newPath, sessionName);
            if (process.platform !== 'darwin') {
              void watchDir(sessionName, state, dir);
            }
            switched = true;
            break;
          }
        }
        if (switched) break;
      } catch { continue; }
    }
  }
  await drainNewLines(sessionName, state);
  return true;
}

export async function retrackLatestRollout(sessionName: string): Promise<boolean> {
  const state = watchers.get(sessionName);
  if (!state || state.stopped) return false;
  return await runSerializedCodexWork(
    sessionName,
    state,
    () => retrackLatestRolloutInner(sessionName, state),
    { coalesce: false },
  );
}

async function retrackLatestRolloutInner(sessionName: string, state: WatcherState): Promise<boolean> {
  const projectDir = state.projectDir || (state.activeFile ? await readCwd(state.activeFile) : null);
  if (!projectDir) return false;
  const currentUuid = state.activeFile ? extractUuidFromPath(state.activeFile) : null;

  const latestPath = await findLatestMatchingRollout(sessionName, projectDir, currentUuid, state.activeFile);

  if (!latestPath) return false;
  logger.info({ sessionName, old: state.activeFile, new: latestPath }, 'codex-watcher: retracking latest rollout after no-text turn');
  if (state.activeFile) claimedFiles.delete(state.activeFile);
  stopRegularFileWatch(state.fileWatch);
  const prevDir = state.workDir;
  const newDir = dirname(latestPath);
  state.activeFile = latestPath;
  state.activeFileIdentity = undefined;
  state.workDir = newDir;
  state.fileOffset = 0;
  state.pendingPartialLine = '';
  claimedFiles.set(latestPath, sessionName);
  if (process.platform !== 'darwin' && newDir !== prevDir) {
    void watchDir(sessionName, state, newDir);
  }
  await drainNewLines(sessionName, state);
  return true;
}

async function finalizeIdleAfterRefresh(sessionName: string, capturedEpoch: number | null): Promise<void> {
  let refreshed = false;
  let retracked = false;
  try {
    refreshed = await refreshTrackedSession(sessionName).catch(() => false);
    if (sessionStates.get(sessionName) !== 'running' && readProcessSharedMachineActivityEpoch(sessionName) === capturedEpoch) {
      retracked = await retrackLatestRollout(sessionName).catch(() => false);
      if (retracked && sessionStates.get(sessionName) !== 'running' && readProcessSharedMachineActivityEpoch(sessionName) === capturedEpoch) {
        refreshed = (await refreshTrackedSession(sessionName).catch(() => false)) || refreshed;
      }
    }
  } finally {
    flushFinalAnswer(sessionName);
    if (watchers.get(sessionName)?.stopped) return;
    if ((refreshed || retracked) && sessionStates.get(sessionName) === 'running') return;
    if (readProcessSharedMachineActivityEpoch(sessionName) !== capturedEpoch) return;
    emitSessionState(sessionName, 'idle', capturedEpoch);
  }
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
      await runSerializedCodexWork(sessionName, state, async () => {
        await drainNewLines(sessionName, state);
        return true;
      });
    },
    knownStat,
  });
}

async function watchDir(sessionName: string, state: WatcherState, dir: string): Promise<void> {
  // On Darwin, ANY directory fs.watch(dir) triggers libuv uv__fsevents_init() and can block
  // close() synchronously in FSEventStreamStop(). Use regular-file kqueue watching + poll instead.
  if (process.platform === 'darwin') {
    if (state.activeFile) await ensureDarwinFileWatch(sessionName, state, state.activeFile);
    return;
  }
  try {
    const watcher = watch(dir, { persistent: false, signal: state.abort.signal });
    for await (const event of watcher as any) {
      if (state.stopped) break;
      if (!event.filename?.startsWith('rollout-') || !event.filename.endsWith('.jsonl')) continue;
      const changedPath = join(dir, event.filename);
      await runSerializedCodexWork(sessionName, state, async () => {
        await maybeSwitchActiveFile(sessionName, state, changedPath);
        await drainNewLines(sessionName, state);
        return true;
      });
    }
  } catch {}
}

async function checkNewer(a: string, b: string | null): Promise<boolean> {
  return isCandidateNewerRegularFile(a, b);
}

async function maybeSwitchActiveFile(sessionName: string, state: WatcherState, candidatePath: string): Promise<void> {
  if (state.stopped || !candidatePath || candidatePath === state.activeFile) return;
  if (isFileClaimedByOther(sessionName, candidatePath)) return;

  const currentUuid = state.activeFile ? extractUuidFromPath(state.activeFile) : null;
  const candidateUuid = extractUuidFromPath(candidatePath);

  // Follow rollover/rotation for the same Codex session file. This handles
  // same-directory file replacement, not just cross-date directory changes.
  if (currentUuid && candidateUuid && candidateUuid !== currentUuid) return;

  if (!(await checkNewer(candidatePath, state.activeFile))) return;

  logger.info({ sessionName, old: state.activeFile, new: candidatePath }, 'codex-watcher: switched active rollout file');
  if (state.activeFile) claimedFiles.delete(state.activeFile);
  stopRegularFileWatch(state.fileWatch);
  state.activeFile = candidatePath;
  state.activeFileIdentity = undefined;
  state.fileOffset = 0;
  state.pendingPartialLine = '';
  claimedFiles.set(candidatePath, sessionName);
  if (process.platform === 'darwin') {
    void ensureDarwinFileWatch(sessionName, state, candidatePath);
  }
}

async function drainNewLines(sessionName: string, state: WatcherState): Promise<void> {
  const targetPath = state.activeFile;
  if (!targetPath) {
    stopRegularFileWatch(state.fileWatch);
    state.activeFileIdentity = undefined;
    return;
  }
  let fh: any = null;
  try {
    fh = await open(targetPath, 'r');
    const s = await fh.stat();
    if (state.stopped || state.activeFile !== targetPath) return;
    if (!s.isFile()) {
      stopRegularFileWatch(state.fileWatch);
      state.activeFileIdentity = undefined;
      state.fileOffset = 0;
      state.pendingPartialLine = '';
      return;
    }
    const nextIdentity: RegularFileIdentity = {
      path: targetPath,
      dev: Number(s.dev),
      ino: Number(s.ino),
    };
    if (state.activeFileIdentity && !sameRegularFileIdentity(state.activeFileIdentity, nextIdentity)) {
      // Same path replaced with a different inode/device: reset offset and partial buffer.
      state.fileOffset = 0;
      state.pendingPartialLine = '';
    }
    state.activeFileIdentity = nextIdentity;
    if (process.platform === 'darwin') {
      void ensureDarwinFileWatch(sessionName, state, targetPath, nextIdentity);
    }
    if (s.size <= state.fileOffset) return;
    const readSize = Math.min(s.size - state.fileOffset, CODEX_DRAIN_MAX_BYTES);
    const buf = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await fh.read(buf, 0, buf.length, state.fileOffset);
    state.fileOffset += bytesRead;
    if (s.size > state.fileOffset) {
      state.rerunWork = true;
    }
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    const fullChunk = (state.pendingPartialLine ?? '') + chunk;
    const lines = fullChunk.split('\n');
    state.pendingPartialLine = lines.pop() ?? '';
    for (const line of lines) { if (state.stopped) break; parseLine(sessionName, line, state.model); }
  } catch (err) {
    if (isEnoentError(err) && state.activeFile === targetPath) {
      stopRegularFileWatch(state.fileWatch);
      state.activeFileIdentity = undefined;
      state.fileOffset = 0;
      state.pendingPartialLine = '';
    }
  } finally { if (fh) await fh.close().catch(() => {}); }
}
