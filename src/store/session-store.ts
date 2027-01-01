import { setSessionIncognito } from '../../shared/session-incognito-context.js';
import { isIncognitoSession, type SessionIncognitoConfig } from '../../shared/session-incognito-types.js';
import { AGY_SDK_PROVIDER_ID, AGY_NATIVE_SESSION_STATE, type AgyNativeSessionState } from '../../shared/agy-agent.js';
import { statSync, readdirSync, rmSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { dirname, join } from 'path';
import { randomBytes, randomUUID } from 'node:crypto';
import type { QwenAuthType } from '../../shared/qwen-auth.js';
import type { TransportEffortLevel } from '../../shared/effort-levels.js';
import {
  isDelegationLimitActive,
  observeProviderLimitSignal,
  type DelegationLimitState,
  type ProviderLimitSignal,
} from '../../shared/delegation-availability.js';
import type { ProviderQuotaMeta } from '../../shared/provider-quota.js';
import type { SessionContextBootstrapState } from '../../shared/session-context-bootstrap.js';
import type { CrossVendorHandoffSessionState } from '../../shared/cross-vendor-handoff.js';
import { isKnownTestSessionLike } from '../../shared/test-session-guard.js';
import {
  SESSIONS_JSON_COMPAT_EXPORT_FORMAT_VERSION,
  SESSIONS_JSON_COMPAT_EXPORT_MARKER_KEY,
  SESSIONS_JSON_COMPAT_EXPORT_MIN_INTERVAL_MS,
  isSessionsJsonCompatExportEnabled,
} from '../../shared/session-store-compat.js';
import { getSessionRuntimeType } from '../../shared/agent-types.js';
import type { TaskPairCreatedSessionMetadata } from '../../shared/task-pair.js';
import { EXECUTION_CLONE_KIND, type ExecutionCloneMetadata } from '../../shared/execution-clone.js';
import { isMarkedSessionLaunchIdentity } from '../../shared/session-resource-lifecycle.js';
import { emitSessionStateProbeCorrection } from './session-state-probe-events.js';
import {
  SESSION_DB_FILE,
  SESSION_DB_LEGACY_IMPORT_DONE,
  SESSION_DB_LEGITIMATE_EMPTY_VALUE,
  SESSION_DB_META_LEGACY_IMPORT,
  SESSION_DB_META_LEGITIMATE_EMPTY,
  EmptyStoreRefusal,
  closeSessionDb,
  commitSessionChanges,
  countSessionRows,
  countSnapshotRows,
  importLegacySessions,
  markLegacyImportDone,
  openSessionDbForWrite,
  openSessionDbReadOnly,
  readSessionDbMeta,
  listSessionBlobHashes,
  readSessionBlobs,
  readSessionPayloads,
  readSessionStoreSnapshot,
  scrubStoredIdentityRows,
  scrubTransportHookCredentialRows,
  vacuumSessionDbIfFragmented,
  readSnapshotBlobs,
  readSnapshotPayloads,
  snapshotSessionDb,
  type SessionDbHandle,
  type SessionDbRow,
} from './session-store-db.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { assertNotRealImcodesPathInTests, isRealImcodesPath, isUnderTestRunner } from '../util/test-home-guard.js';
import { readInstanceLockMetadata, isRecordedProcessIdentityCurrent, type DaemonProcessIdentity } from '../daemon/instance-lock.js';
import logger from '../util/logger.js';
import { SESSION_ERROR_WORKING_DIRECTORY_NOT_FOUND } from '../../shared/session-errors.js';
import {
  LEGACY_JSON_BACKUP_COUNT,
  LEGACY_JSON_FROZEN_SUFFIX,
  SESSIONS_JSON_COMPAT_EXPORT_MAX_BYTES,
  SESSION_DB_BACKUP_COUNT,
  SESSION_DB_BACKUP_TMP_SUFFIX,
  SESSION_DB_META_TRANSPORT_CREDENTIAL_SCRUB,
  SESSION_HOOK_CREDENTIAL_FIELD,
  SESSION_HOOK_CREDENTIAL_MARKER,
  SESSION_IDENTITY_PROMPT_FIELD,
  SESSION_IDENTITY_PROMPT_REF_FIELD,
} from '../../shared/session-store-compat.js';
import { registerMemoryProbe } from '../daemon/memory-probes.js';
import { blobHashesOfPayload, externalizeSessionRecord, hasGenericBlobRefs, hydrateSessionRecord, isTransportSessionRecord, removeStoredIdentity, removeTransportHookCredential } from './session-record-blobs.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import { cleanupIdentityBackups, cleanupLegacyCredentialBackups, redactLegacyJsonCredentialFile, type IdentityBackupCleanupDeps } from './session-identity-backups.js';
import {
  areClosedSessionRemovalsAuthorized,
  authorizeClosedSessionRemoval,
  clearClosedSessionRemovalAuthorizations,
  isClosedSessionRemovalAuthorized,
  pruneClosedSessionRemovalAuthorizations,
  revokeClosedSessionRemovalAuthorization,
} from './session-removal-auth.js';

export { authorizeClosedSessionRemoval };

const DEBOUNCE_MS = 500;
const SESSION_STORE_DISK_VERSION = 2;
/** The pre-SQLite snapshot: read once by the migration, then frozen under this suffix. */
const LEGACY_JSON_FILE = 'sessions.json';
/**
 * Records mutated in place through getSession() (no store call announces them)
 * are picked up by a full compare of every row against what was last written.
 * That compare serialises the whole store (~3 ms at 300 sessions, in yielding
 * slices), so it runs at most this often on a flush, and always on an explicit flushStore() (shutdown).
 */
const FULL_SWEEP_INTERVAL_MS = 5_000;
/** The sweep serialises in slices of at most this long, yielding between them. */
let sweepSliceMs = 2;
/** An online snapshot of the database is taken at most this often; the newest few are kept. */
let backupIntervalMs = 60 * 60 * 1000;
const CREDENTIAL_SCRUB_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];
const MAX_CREDENTIAL_SCRUB_AUTO_RETRIES = 12;
let scrubRetryTimer: ReturnType<typeof setTimeout> | null = null;
let scrubRetryTargetPath: string | null = null;
let scrubRetryAttempts = 0;
let scrubRetryInFlight: Promise<void> | null = null;
let scrubRetryDelayOverrideMs: number | undefined;
let lastScrubRetryAttemptAt = 0;
let uncertifiedSnapshotWarnedForPath: string | null = null;

/** Test seams. */
export function setSessionStoreSweepSliceMsForTests(ms: number | undefined): void {
  sweepSliceMs = ms ?? 2;
}
export function setSessionStoreBackupIntervalMsForTests(ms: number | undefined): void {
  backupIntervalMs = ms ?? 60 * 60 * 1000;
}
export function setSessionStoreScrubRetryDelayMsForTests(ms: number | undefined): void {
  scrubRetryDelayOverrideMs = ms;
}

function storeDir(): string {
  return imcodesStateDir();
}

function dbPath(): string {
  return join(storeDir(), SESSION_DB_FILE);
}

function legacyJsonPath(): string {
  return join(storeDir(), LEGACY_JSON_FILE);
}

export type SessionState = 'running' | 'idle' | 'error' | 'stopped';

// TODO: import from '../agent/session-runtime.js' when available
type RuntimeType = 'process' | 'transport';

export interface SessionRecord extends SessionContextBootstrapState, SessionIncognitoConfig {
  name: string;
  /**
   * Stable identity for this logical session record. It survives daemon and
   * runtime restarts, but is regenerated after a true remove/recreate.
   * Optional at the type boundary so legacy snapshots and callers can be
   * migrated by the authoritative store.
   */
  sessionInstanceId?: string;
  /**
   * Secret minted at each process launch and handed to that process through its environment so the loopback hook server can verify
   * the session name a request claims (shared/hook-session-credential.ts). Local-only: never part of any outbound DTO.
   */
  hookCredential?: string;
  /**
   * Identity of the current process/provider authority. It changes when that
   * authority is replaced, while ordinary state/model updates preserve it.
   * Optional only for legacy/read compatibility; authoritative upserts fill it.
   */
  runtimeEpoch?: string;
  projectName: string;
  role: 'brain' | `w${number}`;
  agentType: string;
  agentVersion?: string;
  projectDir: string;
  state: SessionState;
  /** Human-readable reason for the current error state. Cleared on non-error states. */
  error?: string;
  restarts: number;
  restartTimestamps: number[];
  createdAt: number;
  updatedAt: number;
  /** Opaque backend-specific terminal pane handle (tmux: "%42", WezTerm: numeric pane_id).
   *  Recorded at session creation. Used for pipe-pane streaming (tmux) and name→pane mapping (WezTerm). */
  paneId?: string;
  /** Terminal backend that owns this session's live PTY (`tmux` or `rust-pty`).
   *  Recorded at launch so surviving tmux sessions keep using tmux across daemon upgrades. */
  terminalBackend?: 'tmux' | 'rust-pty';
  /** CC session UUID used with --session-id / --resume for deterministic JSONL path. */
  ccSessionId?: string;
  /** Codex session UUID extracted from rollout filename, used for `codex resume <UUID>`. */
  codexSessionId?: string;
  /** Gemini session UUID obtained from stream-json init event, used for `gemini --resume <UUID>`. */
  geminiSessionId?: string;
  /** OpenCode session ID used for `opencode -s <ID>` deterministic resume/history lookup. */
  opencodeSessionId?: string;
  /** Qwen model ID used for transport sends (`qwen --model <ID>`). */
  qwenModel?: string;
  /** When true, next Qwen session restore must start a fresh conversation (not --resume).
   *  Set after cancel to prevent resuming a stuck tool-call loop. */
  qwenFreshOnResume?: boolean;
  /** Qwen auth source detected from local CLI config/status. */
  qwenAuthType?: QwenAuthType;
  /** Human-readable auth limit text from `qwen auth status`. */
  qwenAuthLimit?: string;
  /** Qwen models available for the current auth source. */
  qwenAvailableModels?: string[];
  /** Copilot models reported by `client.listModels()` (full SDK list, not the
   *  hardcoded fallback). Hydrated by `buildSessionList` for `copilot-sdk`
   *  agent sessions so the web model picker can show every supported model. */
  copilotAvailableModels?: string[];
  /** Cursor models reported by `cursor-agent --list-models`. Hydrated by
   *  `buildSessionList` for `cursor-headless` agent sessions. */
  cursorAvailableModels?: string[];
  /** Codex SDK models reported by the app-server `model/list` RPC. Hydrated
   *  for `codex-sdk` sessions so the web picker can reflect the live model set. */
  codexAvailableModels?: string[];
  /** Generic display model override for UI footer/header. */
  modelDisplay?: string;
  /** User-requested transport model persisted for restart/rebuild/cross-device restore. */
  requestedModel?: string;
  /** Active/effective transport model persisted from runtime/provider state. */
  activeModel?: string;
  /** Generic commercial/plan badge label (e.g. Free, Paid, BYO). */
  planLabel?: string;
  /** Generic permission/sandbox badge label (e.g. all, ask). */
  permissionLabel?: string;
  /** Generic quota/limit badge label (e.g. 1000/day, 60/min). */
  quotaLabel?: string;
  /** Generic quota progress label (e.g. today 12/1000 · 1m 1/60). */
  quotaUsageLabel?: string;
  /** Structured quota metadata for client-side countdown rendering. */
  quotaMeta?: ProviderQuotaMeta;
  /** True when the currently stored quotaMeta was produced by pruning expired windows. */
  quotaPruned?: boolean;
  /**
   * Codex pay-as-you-go usage credit balance (bought once the plan's
   * included 5h/weekly quota runs out) — decimal string, e.g. "12.50".
   * DIFFERENT from the rate-limit "reset credits" affordance
   * (shared/codex-reset-credits.ts), which is never persisted on the
   * session record. See shared/codex-credit-history.ts.
   */
  codexCreditsBalance?: string;
  codexCreditsHasCredits?: boolean;
  codexCreditsUnlimited?: boolean;
  /**
   * Machine-readable provider limit, from a canonical {@link ProviderLimitSignal}.
   *
   * Persisted deliberately. A limit that lived only in memory would be
   * forgotten on every daemon restart, and an orchestrator would go straight
   * back to handing work to an account that is still being refused. Distinct
   * from `quotaMeta`, which is display telemetry and carries no verdict:
   * `usedPercent` is undefined while Claude is healthy, so it cannot answer
   * "are we being refused" and must never be thresholded into one.
   *
   * Cleared by a healthy structured signal, and treated as expired -- not
   * cleared -- once `retryAt` or the bounded fallback passes.
   */
  providerLimit?: DelegationLimitState;
  /** Generic reasoning/thinking effort for supported providers. */
  effort?: TransportEffortLevel;
  /**
   * Provider service tier for this session, when it has one. Persisted so a
   * viewer that reconnects still learns the session is on Codex's Fast tier.
   */
  serviceTier?: string;
  /** Provider-specific transport settings that must not expand the top-level schema. */
  transportConfig?: Record<string, unknown>;
  /** Monotonic server commit version last applied via transport_config updates. */
  transportConfigVersion?: number;
  /** Parent main session name (e.g. `deck_proj_brain`) — links sub-sessions to their parent. */
  parentSession?: string;
  /** Runtime type — 'process' for tmux, 'transport' for network-backed. Defaults to 'process' for backward compat. */
  runtimeType?: RuntimeType;
  /** Transport provider ID (e.g. 'openclaw', 'minimax'). Only set for transport sessions. */
  providerId?: string;
  /** Provider-side session ID/key. For OpenClaw this is the OC session key. */
  providerSessionId?: string;
  /** Provider-side durable resume/session identifier for shared local-sdk providers. */
  providerResumeId?: string;
  /** AG lazy-create evidence; absent legacy state is unknown, never implicitly fresh. */
  agyNativeSessionState?: AgyNativeSessionState;
  /** Session description — used for persona/system prompt injection. */
  description?: string;
  /**
   * Digest of the identity prompt this session last launched with or was refreshed to (identityPromptHash) -- NOT the
   * prompt: that is derived from the identity store when needed and is never stored with the session.
   */
  appliedIdentityHash?: string;
  /** SHA-256 of the explicit startup identity used for deterministic Agent reuse. */
  provisionedIdentityHash?: string;
  /** CC env preset name — persisted so respawn can re-inject the same env vars. */
  ccPreset?: string;
  /** Context window override carried by a provider preset (for example MiniMax-M3 1M). */
  presetContextWindow?: number;
  /** Shell/script launch binary (e.g. "/bin/bash", "fish"). CONFIG, not identity —
   *  inherited by execution clones and synced to the server `sub_sessions.shell_bin`
   *  column. Only meaningful for `shell`/`script` agent sessions. Host-normalized at
   *  launch so a cross-OS path is dropped rather than executed. */
  shellBin?: string | null;
  /** Human-readable label for UI display (e.g. "OC:main", "discord:#general"). */
  label?: string;
  /** True for sessions created by the user (not auto-synced from provider).
   *  User-created sessions must not be deleted/stopped by sync or health checks. */
  userCreated?: boolean;
  /** True once the transport runtime has already injected its "startup memory"
   *  (related-past-work preamble) into the provider context for this session.
   *  Persisted so daemon restart / session restart do NOT re-inject history
   *  into an existing conversation. Reset on /clear (fresh conversation) or
   *  genuine new-session creation. */
  startupMemoryInjected?: boolean;
  /** True once the transport runtime has delivered Cloud Skill Docs startup index
   *  for this provider conversation. Tracked independently from `startupMemoryInjected`
   *  so older/404 sessions still deliver cloud docs once and memory-off sessions do
   *  not repeat cloud docs on cold restore. Reset on `/clear`, `/compact`, or fresh creation. */
  cloudSkillDocsStartupDelivered?: boolean;
  /** SHA-256 fingerprint of the last delivered Cloud Skill Docs catalog + actor binding. */
  cloudSkillDocsDeliveredFingerprint?: string;
  /** Daemon/server cache epoch when `cloudSkillDocsDeliveredFingerprint` was delivered/verified. */
  cloudSkillDocsDeliveredEpoch?: string;
  /** Epoch ms when `cloudSkillDocsDeliveredFingerprint` was last verified against server/cache. */
  cloudSkillDocsLastVerifiedAt?: number;
  /** Canonical actor/session ledger key corresponding to `cloudSkillDocsDeliveredFingerprint`. */
  cloudSkillDocsDeliveredActorKey?: string;
  /** True when the last delivered Cloud Skill Docs catalog for this actor was non-empty. */
  cloudSkillDocsDeliveredHadNonEmpty?: boolean;
  /** Per-actor persisted delivery/verification state for cold-restore isolation. */
  cloudSkillDocsActorStates?: Record<string, import('../../shared/cloud-docs.js').CloudSkillDocsActorDeliveryState>;
  /** True once a persistent provider conversation has seen participant or mixed turns. */
  cloudSkillDocsSharedHistory?: boolean;
  cloudSkillDocsPrivateInThread?: boolean;
  /** Persistent thread Cloud Skill Docs scope (visibility/audienceDigest/itemIds) for contraction & audience rotation. */
  cloudSkillDocsThreadScope?: import('../../shared/cloud-docs.js').CloudSkillDocsThreadScope;
  /** Ring buffer of per-turn memory-ID sets that have been injected into
   *  this session's recall prompts (most recent first, bounded by
   *  RECENT_INJECTION_HISTORY_SIZE). Persisted so daemon restart does not
   *  re-dedup from zero and re-inject the same memories into an agent that
   *  already has them in its own conversation history.
   *
   *  Semantics match the in-memory Map in recent-injection-history.ts:
   *  1 turn = 1 inner array (regardless of how many IDs it carries).
   *  Wiped on `/clear` / fresh-restart alongside the runtime state. */
  recentInjectionHistory?: string[][];
  /** Content fingerprints of project recent-summary entries already delivered
   *  to this conversation. Unlike recentInjectionHistory this is an exact
   *  conversation-lifetime ledger: it prevents startup/subsequent summary
   *  synchronization from repeating after daemon restart. Cleared only for a
   *  genuinely fresh conversation (`/clear` / fresh restart). */
  summarySyncFingerprints?: string[];
  /** Cross-vendor continuity ledger and at-most-once pending handoff pack. */
  crossVendorHandoff?: CrossVendorHandoffSessionState;
  /** Execution-clone metadata. Present ONLY for ephemeral execution-clone
   *  sub-sessions (`kind: 'execution_clone'`). First-class field — NEVER stored
   *  inside `transportConfig` (the transport-identity scrubber would strip
   *  identity-like keys). Read by the health-poller clone-skip, the clone GC
   *  sweep, the daemon→server metadata sync, and authorized status surfaces.
   *  Persisted in the FIRST session-store upsert so a crash between create and
   *  sync still leaves a sweepable record. */
  executionCloneMetadata?: ExecutionCloneMetadata;
  /** Present on a sub-session that pair_create itself created (creator, pair, role): what a recycling feature selects on. Sticky across upserts. */
  pairCreatedMetadata?: TaskPairCreatedSessionMetadata;
  /**
   * Durable, instance-bound demand that every runtime serving this session
   * withholds provider-native agent tools (shared/native-collaboration-policy.ts
   * SESSION_FENCE). Set when the session takes supervised authority it could not
   * yet prove; never cleared by an incidental record rebuild, and meaningless
   * for any other instance that reuses the name.
   */
  nativeAgentFenceRequired?: { sessionInstanceId: string; requiredAt: number };
  /**
   * The native-agent fence a PROCESS runtime was actually launched with, bound
   * to the exact instance and runtime epoch it was decided for. A proof from an
   * older epoch or another instance proves nothing about the live runtime.
   */
  nativeAgentLaunchFence?: {
    fence: 'disabled' | 'provider_default';
    sessionInstanceId: string;
    runtimeEpoch: string;
    decidedAt: number;
  };
}

export interface SessionStore {
  sessions: Record<string, SessionRecord>;
}

export interface LoadStoreOptions {
  /**
   * Probe terminal-backed sessions after loading. Disable for short-lived
   * read-only consumers such as MCP tool calls that only need a fresh
   * persisted snapshot.
   */
  probe?: boolean;
}

export interface SessionStoreWriteAuthority {
  identity: DaemonProcessIdentity;
  metadataPath: string;
}

let writeTimer: ReturnType<typeof setTimeout> | null = null;
let writeTimerPath: string | null = null;
let writeQueue: Promise<void> = Promise.resolve();
let pendingWrite: Promise<void> | null = null;
let startupProbeGeneration = 0;
let authorityResetEpoch = 0;
let store: SessionStore = { sessions: {} };
let storeLoaded = false;
let storeWriteAuthority: SessionStoreWriteAuthority | null = null;
/** The writer connection: only a process with write authority ever opens one. */
let writerDb: SessionDbHandle | null = null;
/** name -> payload of every row as last committed by (or loaded into) this process. */
let committedPayloads = new Map<string, string>();
/** Sessions changed through the store API since the last commit: the only rows a normal flush touches. */
const dirtyNames = new Set<string>();
let lastFullSweepAt = 0;
let fullSweepRequested = true;
let lastBackupAt = 0;
let backupInFlight: Promise<void> | null = null;
let allowEmptyStoreWrite = false;
let warnedReadOnlyWrite = false;
/** sessions.json compatibility export (shared/session-store-compat.ts): write-only, off the main thread. */
let compatExportPending = false;
let compatExportTimer: ReturnType<typeof setTimeout> | null = null;
let lastCompatExportAt = 0;
let compatExportChain: Promise<void> = Promise.resolve();
/**
 * Set once by the daemon after its startup load: from then on this process's
 * in-memory store is the authority for the persisted sessions, and a read-only
 * refresh (`loadStore({ probe: false })`, e.g. the in-daemon send_message
 * target list) must never replace it with whatever happens to be on disk.
 * Replacing it let a foreign/partial snapshot silently wipe the daemon's live
 * main sessions, which the daemon then persisted.
 */
let storeAuthoritative = false;

export function markSessionStoreAuthoritative(
  identity?: DaemonProcessIdentity,
  metadataPath = join(resolveImcodesHome(), 'daemon.lock.json'),
): void {
  storeAuthoritative = true;
  if (identity) {
    storeWriteAuthority = { identity, metadataPath };
    warnedReadOnlyWrite = false;
  }
}

/** The daemon calls this immediately after acquiring its instance lock. */
export function configureSessionStoreWriteAuthority(
  identity: DaemonProcessIdentity,
  metadataPath = join(resolveImcodesHome(), 'daemon.lock.json'),
): void {
  storeWriteAuthority = { identity, metadataPath };
  warnedReadOnlyWrite = false;
}

/** Explicit administrative action allowing an empty store to replace a non-empty snapshot. */
export function authorizeEmptySessionStoreWrite(): void {
  allowEmptyStoreWrite = true;
}

/** Test seam: return to the non-authoritative (consumer) default. */
export function resetSessionStoreAuthorityForTests(): void {
  startupProbeGeneration += 1;
  authorityResetEpoch += 1;
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  writeTimerPath = null;
  storeAuthoritative = false;
  storeWriteAuthority = null;
  storeLoaded = false;
  allowEmptyStoreWrite = false;
  clearClosedSessionRemovalAuthorizations();
  warnedReadOnlyWrite = false;
  closeSessionDb(writerDb);
  writerDb = null;
  committedPayloads = new Map();
  dirtyNames.clear();
  lastFullSweepAt = 0;
  fullSweepRequested = true;
  lastBackupAt = 0;
  clearCredentialScrubRetry();
  scrubRetryDelayOverrideMs = undefined;
  resetCompatExportForTests();
  sweepSliceMs = 2;
  backupIntervalMs = 60 * 60 * 1000;
}

function isPersistableSessionRecord(record: SessionRecord): boolean {
  return !isIncognitoSession(record) && !isKnownTestSessionLike({
    name: record.name,
    projectName: record.projectName,
    projectDir: record.projectDir,
    parentSession: record.parentSession,
  });
}

function testSessionWouldTouchRealStore(targetPath: string): boolean {
  return isRealImcodesPath(targetPath) && sessionValues().some((record) => isKnownTestSessionLike({
    name: record.name,
    projectName: record.projectName,
    projectDir: record.projectDir,
    parentSession: record.parentSession,
  }));
}

/**
 * @param verifyProcess false skips the process-identity probe (a synchronous `ps`/PowerShell
 * spawn, ~5 ms on macOS and seconds on a loaded Windows host) and keeps the cheap lock-metadata
 * ownership check. Only the write-only compatibility export uses that: it follows a database
 * write that already passed the full check, and must not double the probes per flush.
 */
function hasWriteAuthority(targetPath: string, verifyProcess = true): boolean {
  assertNotRealImcodesPathInTests(targetPath, SESSION_DB_FILE);
  if (testSessionWouldTouchRealStore(targetPath)) {
    throw new Error(`refusing to persist test-looking sessions in the real ~/.imcodes (${targetPath})`);
  }
  // Vitest and explicitly marked test processes are allowed to exercise the
  // real persistence implementation, but only inside an isolated HOME.
  if (isUnderTestRunner() && !isRealImcodesPath(targetPath)) return true;
  const authority = storeWriteAuthority;
  if (!authority) {
    if (!warnedReadOnlyWrite) {
      warnedReadOnlyWrite = true;
      logger.warn({ targetPath }, 'Session store is read-only: process does not own the daemon instance lock');
    }
    return false;
  }
  const lock = readInstanceLockMetadata(authority.metadataPath);
  if (!lock
    || lock.pid !== authority.identity.pid
    || lock.startToken !== authority.identity.startToken
    || (verifyProcess && !isRecordedProcessIdentityCurrent(authority.identity))) {
    if (!warnedReadOnlyWrite) {
      warnedReadOnlyWrite = true;
      logger.warn({ targetPath }, 'Session store write refused: daemon lock ownership changed');
    }
    return false;
  }
  return true;
}

/** The newest non-empty pre-SQLite rotated backup (sessions.json.1-.5): a migration source when sessions.json is missing or empty. */
async function readNewestLegacyJsonBackup(jsonPath: string): Promise<{ store: SessionStore; legacy: boolean } | null> {
  for (let index = 1; index <= LEGACY_JSON_BACKUP_COUNT; index += 1) {
    try {
      const raw = await readFile(`${jsonPath}.${index}`, 'utf8');
      const hydrated = hydrateStore(JSON.parse(raw));
      if (hydrated && Object.keys(hydrated.store.sessions).length > 0) return hydrated;
    } catch {
      // A missing or partially-written older backup is skipped; startup must
      // never fail just because one historical snapshot is corrupt.
    }
  }
  return null;
}

/** One session as a database row. The record is stored whole, as compact JSON. */
/**
 * Hash -> text of every large field this process has seen (loaded or externalised): the export's identity
 * table, and the one shared string per distinct text. Pruned to what committed rows still refer to.
 */
const blobTextByHash = new Map<string, string>();
/** Hashes the database already holds, so a row write sends only blobs it does not have. */
let knownBlobHashes = new Set<string>();
let lastVacuumCheckAt = 0;

/** Forget the text of blobs no committed row refers to. */
function pruneBlobTexts(): void {
  const referenced = new Set<string>();
  for (const payload of committedPayloads.values()) for (const hash of blobHashesOfPayload(payload)) referenced.add(hash);
  for (const hash of [...blobTextByHash.keys()]) if (!referenced.has(hash)) blobTextByHash.delete(hash);
}

function rowFromRecord(name: string, record: SessionRecord): SessionDbRow | null {
  let payload: string;
  let blobs: SessionDbRow['blobs'];
  try {
    const externalized = externalizeSessionRecord(record);
    payload = externalized.payload;
    blobs = externalized.blobs;
    for (const blob of blobs) blobTextByHash.set(blob.hash, blob.text);
  } catch (error) {
    // One unserialisable record must not stop every other session persisting.
    logger.error({ err: error, session: name }, 'Session record cannot be serialised; skipped');
    return null;
  }
  return {
    name,
    projectName: typeof record.projectName === 'string' ? record.projectName : '',
    parentSession: typeof record.parentSession === 'string' ? record.parentSession : null,
    agentType: typeof record.agentType === 'string' ? record.agentType : '',
    state: typeof record.state === 'string' ? record.state : '',
    updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
    payload,
    ...(blobs && blobs.length > 0 ? { blobs } : {}),
  };
}

/** Rows read from the database, as records. A row that no longer parses is skipped, never fatal. */
function recordsFromPayloads(payloads: Map<string, string>, blobs: ReadonlyMap<string, string> = new Map()): Record<string, SessionRecord> {
  const sessions: Record<string, SessionRecord> = {};
  const lookup = (hash: string): string | undefined => blobs.get(hash) ?? blobTextByHash.get(hash);
  for (const [name, payload] of payloads) {
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (!isObjectRecord(parsed) || isIncognitoSession(parsed)) continue;
      const hydrated = hydrateSessionRecord(parsed, lookup, (field, hash) => {
        logger.warn({ session: name, field, hash }, 'Session row refers to a missing blob; the field is left unset');
      });
      sessions[name] = hydrated as unknown as SessionRecord;
    } catch (error) {
      logger.error({ err: error, session: name }, 'Session row is not valid JSON; skipped');
    }
  }
  for (const [hash, text] of blobs) blobTextByHash.set(hash, text);
  return sessions;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hydrateStore(value: unknown): { store: SessionStore; legacy: boolean } | null {
  if (!isObjectRecord(value) || !isObjectRecord(value.sessions)) return null;
  // A pre-SQLite sessions.json carried the identity prompt inline on every session (legacy) or by reference into
  // its own `identityPrompts` table (v2). It is not session state: it is dropped here, leaving only the short digests.
  const table = isObjectRecord(value.identityPrompts) ? value.identityPrompts : null;
  const sessions: Record<string, SessionRecord> = {};
  for (const [name, rawRecord] of Object.entries(value.sessions)) {
    if (!isObjectRecord(rawRecord) || isIncognitoSession(rawRecord)) continue;
    const record: Record<string, unknown> = { ...rawRecord };
    const reference = record[SESSION_IDENTITY_PROMPT_REF_FIELD];
    const inline = record[SESSION_IDENTITY_PROMPT_FIELD];
    const text = typeof inline === 'string'
      ? inline
      : table && typeof reference === 'string' && Object.prototype.hasOwnProperty.call(table, reference) && typeof table[reference] === 'string'
        ? table[reference] as string
        : undefined;
    removeStoredIdentity(record, text);
    removeTransportHookCredential(record);
    sessions[name] = record as unknown as SessionRecord;
  }
  return { store: { sessions }, legacy: table === null };
}

function pruneNonPersistableSessions(): boolean {
  const before = Object.keys(store.sessions).length;
  store.sessions = Object.fromEntries(
    Object.entries(store.sessions).filter(([, record]) => isPersistableSessionRecord(record)),
  );
  return Object.keys(store.sessions).length !== before;
}

/** The writer connection for `targetPath`, opened (and the schema created) on first use. */
function writerHandle(targetPath: string): SessionDbHandle {
  if (writerDb && writerDb.path === targetPath) return writerDb;
  // HOME rotates between test workers: what was committed to another database says nothing about this one.
  closeSessionDb(writerDb);
  writerDb = null;
  committedPayloads = new Map();
  knownBlobHashes = new Set();
  blobTextByHash.clear();
  dirtyNames.clear();
  clearClosedSessionRemovalAuthorizations();
  clearCredentialScrubRetry();
  fullSweepRequested = true;
  lastBackupAt = 0;
  writerDb = openSessionDbForWrite(targetPath);
  knownBlobHashes = listSessionBlobHashes(writerDb);
  return writerDb;
}

/**
 * One-time import of the pre-SQLite sessions.json, on the first start of a
 * build that has the database. Atomic (rows and the "imported" marker commit
 * together), idempotent, and safe to retry after an interruption. The file is
 * frozen under a new name afterwards as a rollback export and never read again.
 * An unreadable file is reported and left exactly where it is.
 */
async function migrateLegacyJson(handle: SessionDbHandle): Promise<void> {
  if (readSessionDbMeta(handle, SESSION_DB_META_LEGACY_IMPORT) === SESSION_DB_LEGACY_IMPORT_DONE) return;
  const jsonPath = legacyJsonPath();
  let source: { store: SessionStore; legacy: boolean } | null = null;
  let unreadable = false;
  let sourceIsFile = false;
  try {
    const raw = await readFile(jsonPath, 'utf8');
    try {
      source = hydrateStore(JSON.parse(raw));
      sourceIsFile = source !== null;
      if (!source) unreadable = true;
    } catch {
      unreadable = true;
    }
  } catch (err) {
    if ((err as { code?: string } | null)?.code !== 'ENOENT') unreadable = true;
  }
  if (unreadable) {
    logger.error({ jsonPath }, 'sessions.json could not be read for migration to SQLite; it is left untouched');
  }
  if (!source || Object.keys(source.store.sessions).length === 0) {
    const backup = await readNewestLegacyJsonBackup(jsonPath);
    if (backup) {
      source = backup;
      sourceIsFile = false;
      logger.warn({ jsonPath }, 'sessions.json was missing or empty; migrating the newest non-empty backup instead');
    }
  }
  // Retry on the next start rather than record "nothing to migrate" for a file we could not read.
  if (unreadable && (!source || Object.keys(source.store.sessions).length === 0)) return;
  const rows: SessionDbRow[] = [];
  for (const [name, record] of Object.entries(source?.store.sessions ?? {})) {
    if (!isObjectRecord(record)) continue;
    const row = rowFromRecord(name, record as unknown as SessionRecord);
    if (row) rows.push(row);
  }
  if (rows.length === 0) {
    markLegacyImportDone(handle);
  } else {
    const result = importLegacySessions(handle, rows);
    if ('imported' in result) {
      logger.info({ imported: result.imported }, 'Migrated sessions.json to SQLite');
      if (result.keptExisting > 0) {
        logger.warn({ keptExisting: result.keptExisting }, 'sessions.json was imported into a database that already had sessions: the database rows were kept, only missing sessions were added');
      }
    } else {
      logger.warn({ skipped: result.skipped }, 'sessions.json import skipped');
    }
  }
  if (sourceIsFile) {
    try { await rename(jsonPath, `${jsonPath}${LEGACY_JSON_FROZEN_SUFFIX}`); } catch { /* frozen export is best effort; the marker already says the file is never read again */ }
  }
}

/**
 * Whether the one-time sessions.json import is recorded as done in the database `handle` owns.
 *
 * INVARIANT: until it is, sessions.json may be the user's only copy of their sessions (a
 * corrupt file is left exactly where it is so it can be repaired and migrated on a later
 * start), so NOTHING in this build may write it -- the write-only compatibility export
 * included. That export was requested by every load, including the ones whose import could
 * not run, and replaced the unreadable/repaired file with a dump of the still-empty
 * database: the next start then migrated nothing (macOS CI flake, dev c4e92ab9c).
 */
function legacyImportDone(handle: SessionDbHandle | null): boolean {
  return handle !== null && readSessionDbMeta(handle, SESSION_DB_META_LEGACY_IMPORT) === SESSION_DB_LEGACY_IMPORT_DONE;
}

/** Remove stored identity prompts from the database; null when that failed (the rows stay as they were, the next start retries). */
function removeStoredIdentityFromDatabase(handle: SessionDbHandle): { scrubbedRows: number; compacted: boolean } | null {
  try {
    const result = scrubStoredIdentityRows(handle);
    if (result.scrubbedRows > 0) {
      logger.info({ rows: result.scrubbedRows, compacted: result.compacted }, 'Removed stored identity prompts from the session database (they are derived from the identity store when a session launches)');
    }
    if (!result.compacted && result.scrubbedRows > 0) {
      logger.warn('Session database could not be compacted after the identity prompts were removed; their bytes stay in the free pages until the next start compacts it');
    }
    return result;
  } catch (error) {
    logger.error({ err: error }, 'Stored identity prompts could not be removed from the session database; the next start retries');
    return null;
  }
}

/** Remove persisted hook credentials from transport session rows in the database; null on failure so the next start retries. */
function removeTransportHookCredentialsFromDatabase(handle: SessionDbHandle): { scrubbedRows: number; compacted: boolean } | null {
  try {
    const result = scrubTransportHookCredentialRows(handle);
    if (result.scrubbedRows > 0) {
      logger.info({ rows: result.scrubbedRows, compacted: result.compacted }, 'Removed persisted hook credentials from transport session database rows');
    }
    if (!result.compacted && result.scrubbedRows > 0) {
      logger.warn('Session database could not be compacted after transport hook credentials were removed; the next start retries');
    }
    return result;
  } catch (error) {
    logger.error({ err: error }, 'Transport hook credentials could not be removed from the session database; the next start retries');
    return null;
  }
}

/** Databases whose rotation products this process already cleaned (a process never writes a prompt, so once is enough). */
const identityBackupCleanupStarted = new Set<string>();
let identityBackupCleanup: Promise<void> = Promise.resolve();
let identityBackupCleanupDeps: IdentityBackupCleanupDeps = {};

/** In the background: loading must not wait for scanning up to eight old files, and nothing here may fail a start. */
function startIdentityBackupCleanup(targetPath: string, opts: { identity: boolean; credential: boolean }): void {
  if (identityBackupCleanupStarted.has(targetPath)) return;
  if (!opts.identity && !opts.credential) return;
  identityBackupCleanupStarted.add(targetPath);
  const jsonPath = join(dirname(targetPath), LEGACY_JSON_FILE);
  identityBackupCleanup = (async () => {
    if (opts.identity) {
      const result = await cleanupIdentityBackups(targetPath, jsonPath, identityBackupCleanupDeps);
      if (result.removed.length > 0) {
        // The newest snapshot may be gone: let the next flush write a clean one instead of waiting out the interval.
        if (dbPath() === targetPath) lastBackupAt = 0;
        logger.info({ removed: result.removed }, 'Removed old session backups that held a copy of the identity prompt; clean ones are written on the normal schedule');
      }
      if (result.failed.length > 0) logger.warn({ failed: result.failed }, 'Old session backups holding a copy of the identity prompt could not be removed; the next start retries');
      if (result.untouched.length > 0 && (result.removed.length > 0 || result.failed.length > 0)) {
        logger.info({ files: result.untouched }, 'Other session files in the state directory were left untouched (not made by the daemon rotation); delete them if they are not needed');
      }
    }
    if (opts.credential) {
      const credResult = await cleanupLegacyCredentialBackups(targetPath, jsonPath, identityBackupCleanupDeps);
      if (credResult.removed.length > 0 || credResult.sanitized.length > 0) {
        if (dbPath() === targetPath) lastBackupAt = 0;
        logger.info({ removed: credResult.removed, sanitized: credResult.sanitized }, 'Cleaned old session backups that held persisted hook credentials');
      }
      if (credResult.failed.length > 0) {
        logger.warn({ failed: credResult.failed }, 'Old session backups holding persisted hook credentials could not be cleaned; the next start retries');
      }
    }
  })().catch((error) => { logger.warn({ err: error }, 'Cleaning old session backups failed; the next start retries'); });
}

/** Test seams: wait for the background cleanup; forget which databases were cleaned; inject the file removal. */
export async function waitForIdentityBackupCleanupForTests(): Promise<void> { await identityBackupCleanup; }
export const waitForCredentialBackupCleanupForTests = waitForIdentityBackupCleanupForTests;
export function resetIdentityBackupCleanupForTests(deps: IdentityBackupCleanupDeps = {}): void {
  identityBackupCleanupStarted.clear();
  identityBackupCleanup = Promise.resolve();
  identityBackupCleanupDeps = deps;
}

/** An empty database with a usable snapshot beside it: restore the newest non-empty one. */
function restoreFromDatabaseSnapshot(handle: SessionDbHandle, targetPath: string): Map<string, string> | null {
  for (let index = 1; index <= SESSION_DB_BACKUP_COUNT; index += 1) {
    const snapshot = `${targetPath}.bak.${index}`;
    if (!countSnapshotRows(snapshot)) continue;
    const payloads = readSnapshotPayloads(snapshot);
    if (!payloads || payloads.size === 0) continue;
    const snapshotBlobs = readSnapshotBlobs(snapshot);
    const snapshotRecords = recordsFromPayloads(payloads, snapshotBlobs);
    const upserts: SessionDbRow[] = [];
    for (const name of payloads.keys()) {
      try {
        const record = snapshotRecords[name];
        if (!record) continue;
        const row = rowFromRecord(name, record);
        if (row) upserts.push(row);
      } catch { /* a bad row in an old snapshot is skipped */ }
    }
    if (upserts.length === 0) continue;
    commitSessionChanges(handle, { upserts, deletes: [], allowEmpty: true });
    logger.warn({ snapshot, restored: upserts.length }, 'Session store was empty; restored the newest non-empty database snapshot');
    return new Map(upserts.map((row) => [row.name, row.payload]));
  }
  return null;
}

/** Read-only consumers: the database when it has been migrated, else the pre-SQLite file (never written). */
async function readWithoutAuthority(targetPath: string): Promise<Record<string, SessionRecord> | null> {
  const reader = openSessionDbReadOnly(targetPath);
  try {
    if (reader && readSessionDbMeta(reader, SESSION_DB_META_LEGACY_IMPORT) === SESSION_DB_LEGACY_IMPORT_DONE) {
      const snapshot = readSessionStoreSnapshot(reader);
      return recordsFromPayloads(snapshot.payloads, snapshot.blobs);
    }
  } finally {
    closeSessionDb(reader);
  }
  // Not migrated yet (an older daemon still owns sessions.json).
  const jsonPath = legacyJsonPath();
  assertNotRealImcodesPathInTests(jsonPath, LEGACY_JSON_FILE);
  try {
    const hydrated = hydrateStore(JSON.parse(await readFile(jsonPath, 'utf8')));
    if (hydrated && Object.keys(hydrated.store.sessions).length > 0) return hydrated.store.sessions;
    const backup = await readNewestLegacyJsonBackup(jsonPath);
    return backup ? backup.store.sessions : hydrated ? hydrated.store.sessions : null;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') {
      const backup = await readNewestLegacyJsonBackup(jsonPath);
      return backup ? backup.store.sessions : {};
    }
    throw err;
  }
}

function installFreshTransportCredentials(sessions: Record<string, SessionRecord>): void {
  for (const session of Object.values(sessions)) {
    if (isTransportSessionRecord(session as unknown as Record<string, unknown>) && !session.hookCredential?.trim()) {
      Object.defineProperty(session, 'hookCredential', {
        value: randomBytes(32).toString('hex'),
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }
  }
}

function cleanupStaleBackupStagingDirs(targetPath: string): void {
  try {
    const dir = dirname(targetPath);
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith('.bak-staging-')) {
        rmSync(join(dir, entry), { recursive: true, force: true });
      }
    }
  } catch { /* best effort on unreadable/missing dir */ }
}

export async function loadStore(options: LoadStoreOptions = {}): Promise<SessionStore> {
  // Bind every asynchronous consequence of this load to the same store path.
  // HOME is stable in production, but test workers deliberately rotate it;
  // a delayed startup probe must never write an old snapshot into the next
  // authority's database after that rotation.
  const targetPath = dbPath();
  assertNotRealImcodesPathInTests(targetPath, SESSION_DB_FILE);
  // The authoritative owner already holds the live in-memory state (including
  // in-memory-only transport credentials); reloading from disk mid-daemon would
  // wipe live credentials and race background snapshots.
  if (storeAuthoritative) return store;
  await drainPendingWritesForRead();
  const canWrite = hasWriteAuthority(targetPath);
  let dirty = false;
  try {
    if (canWrite) {
      await mkdir(dirname(targetPath), { recursive: true });
      cleanupStaleBackupStagingDirs(targetPath);
      const handle = writerHandle(targetPath);
      // An export from an earlier load must finish (bounded) before this one reads and freezes
      // sessions.json, so a late file replacement can never land between its read and its rename.
      await settleCompatExportBeforeMigration();
      await migrateLegacyJson(handle);
      // The identity prompt and persisted transport hook credentials are not durable state: clean BEFORE reading.
      const identityScrub = removeStoredIdentityFromDatabase(handle);
      const credentialScrub = removeTransportHookCredentialsFromDatabase(handle);
      if (readSessionDbMeta(handle, SESSION_DB_META_TRANSPORT_CREDENTIAL_SCRUB) !== 'done') {
        scheduleCredentialScrubRetry(targetPath);
      }
      let payloads = readSessionPayloads(handle);
      if (
        payloads.size === 0
        && readSessionDbMeta(handle, SESSION_DB_META_LEGITIMATE_EMPTY) !== SESSION_DB_LEGITIMATE_EMPTY_VALUE
      ) {
        const restored = restoreFromDatabaseSnapshot(handle, targetPath);
        if (restored) { payloads = restored; dirty = true; }
      }
      committedPayloads = payloads;
      const loadedSessions = recordsFromPayloads(payloads, readSessionBlobs(handle));
      // Mint fresh in-memory hookCredentials BEFORE publishing store.sessions so hook handlers enforce
      // credentials immediately on startup (even before delayed/lazy transport restore connects).
      installFreshTransportCredentials(loadedSessions);
      store = { sessions: loadedSessions };
      // Only after a durable SQLite import: strip any remaining credentials in sessions.json and its
      // daemon-frozen .migrated-to-sqlite rollback file (independent of compat export sunset or size budget),
      // then schedule compat export and background backup sanitization.
      if (legacyImportDone(handle)) {
        const liveJson = legacyJsonPath();
        const frozenJson = `${liveJson}${LEGACY_JSON_FROZEN_SUFFIX}`;
        for (const candidate of [liveJson, frozenJson]) {
          const redacted = await redactLegacyJsonCredentialFile(candidate);
          if (redacted.error) {
            logger.warn({ path: candidate, error: redacted.error }, 'Failed to redact hook credentials in legacy JSON file');
          }
        }
        scheduleCompatExport(targetPath, true);
      }
      // Only once the live database is clean AND the import of sessions.json is done (those backups are its source until then).
      if (legacyImportDone(handle) && (identityScrub || credentialScrub)) {
        startIdentityBackupCleanup(targetPath, {
          identity: Boolean(identityScrub),
          credential: Boolean(credentialScrub),
        });
      }
    } else {
      const sessions = await readWithoutAuthority(targetPath);
      if (sessions) store = { sessions };
    }
  } catch (err) {
    // Reset to an empty store ONLY when nothing is stored. A transient read
    // failure (a locked database, an IO hiccup under load) must NOT wipe every
    // session -- keep the last good in-memory store. Otherwise a reload (e.g.
    // send_message's refresh) can momentarily expose zero sessions, which
    // surfaced as flaky CI: `send_message` intermittently returned
    // status:'error' (target not found).
    logger.warn({ err, targetPath }, 'Session store read failed; keeping the last good in-memory store');
  }
  storeLoaded = true;
  if (dirty) fullSweepRequested = true;
  // Read-only consumers (probe:false -- e.g. an MCP tool refreshing its send
  // targets) return the freshly-read snapshot as-is: NO prune/reconcile/probe
  // and NO scheduleWrite. Such a consumer does not own the store, and letting
  // it write back its (possibly stale) in-memory copy would clobber the
  // daemon's writes -- intermittently dropping a just-added session and failing
  // send_message (flaky CI at the memory-mcp send-refresh path).
  if (options.probe === false) return store;
  if (dirty) scheduleWrite(targetPath);
  if (pruneNonPersistableSessions()) { fullSweepRequested = true; scheduleWrite(targetPath); }
  if (reconcilePersistedSessions()) { fullSweepRequested = true; scheduleWrite(targetPath); }
  // Probe actual state of each session via terminal detection.
  // Without this, stale "running" states from before daemon restart persist
  // and cause UI animations to trigger for idle agents.
  void probeSessionStates(targetPath);
  return store;
}

/**
 * Reconcile persisted records on daemon startup:
 *
 *  1) Backfill `runtimeType` for records persisted before that field existed.
 *     CRITICAL: without this, transport SDK sessions (`claude-code-sdk`,
 *     `codex-sdk`, etc.) read back with `runtimeType === undefined`. The
 *     lifecycle health poller and `restartSession` then treat them as
 *     tmux-backed and cycle them into `state: 'error'` on every daemon
 *     restart (because there is no tmux pane to attach).
 *
 *  2) Auto-recover `state: 'error'` to `stopped`. The error state is reached
 *     only when the restart budget (3 restarts / 5 min) is exhausted. By the
 *     time a fresh daemon process has loaded, the rate window has elapsed and
 *     the proximate cause (often "tmux pane killed when previous daemon
 *     OOM'd") no longer applies. Letting sessions retry once more avoids
 *     requiring manual web-UI intervention after every daemon crash.
 *
 * Returns true when any record was mutated and the store needs flushing.
 */
function reconcilePersistedSessions(): boolean {
  let mutated = false;
  for (const session of Object.values(store.sessions)) {
    if (!isUsableSessionIdentity(session.sessionInstanceId)) {
      session.sessionInstanceId = createSessionInstanceId();
      mutated = true;
    }
    if (!isUsableSessionIdentity(session.runtimeEpoch)) {
      session.runtimeEpoch = createRuntimeEpoch();
      mutated = true;
    }
    if (!session.runtimeType && typeof session.agentType === 'string') {
      session.runtimeType = getSessionRuntimeType(session.agentType);
      mutated = true;
    }
    // A missing working directory is a durable user-actionable condition. Do
    // not silently turn it back into `stopped` on every daemon boot: restore
    // would retry the same invalid path forever (notably ConPTY error 267 on
    // Windows). The user can fix the directory and then explicitly restart.
    const hasMissingWorkingDirectoryError = session.state === 'error'
      && typeof session.error === 'string'
      && session.error.startsWith(`${SESSION_ERROR_WORKING_DIRECTORY_NOT_FOUND}:`);
    if (hasMissingWorkingDirectoryError) {
      continue;
    }
    if (session.state === 'error') {
      session.state = 'stopped';
      delete session.error;
      session.restarts = 0;
      session.restartTimestamps = [];
      session.updatedAt = Date.now();
      mutated = true;
    } else if (session.error) {
      delete session.error;
      session.updatedAt = Date.now();
      mutated = true;
    }
  }
  return mutated;
}

/** After loadStore, detect actual state of each session from terminal and emit corrections. */
async function probeSessionStates(targetPath: string): Promise<void> {
  const probeGen = startupProbeGeneration;
  // Snapshot loaded non-transport running sessions before any await so sessions
  // upserted immediately after `await loadStore()` are never probed by this pass.
  const candidates = Object.values(store.sessions).filter(
    (s) => s.state === 'running' && s.runtimeType !== 'transport',
  );
  if (candidates.length === 0) return;
  try {
    const { detectStatusAsync } = await import('../agent/detect.js');
    if (startupProbeGeneration !== probeGen) return;
    let mutated = false;
    for (const s of candidates) {
      if (startupProbeGeneration !== probeGen) return;
      if (store.sessions[s.name] !== s || s.state !== 'running') continue;
      let newState: 'idle' | 'running' = 'running';
      try {
        const status = await detectStatusAsync(s.name, s.agentType as import('../agent/detect.js').AgentType);
        newState = status === 'idle' ? 'idle' : 'running';
      } catch {
        // tmux session may not exist — mark idle
        newState = 'idle';
      }
      if (startupProbeGeneration !== probeGen) return;
      if (store.sessions[s.name] === s && s.state === 'running' && newState !== s.state) {
        s.state = newState;
        s.updatedAt = Date.now();
        mutated = true;
        markDirty(s.name);
        emitSessionStateProbeCorrection(s.name, newState);
      }
    }
    if (mutated && startupProbeGeneration === probeGen) scheduleWrite(targetPath);
  } catch { /* probeSessionStates is best-effort — don't crash daemon */ }
}

function scheduleWrite(targetPath = dbPath()): void {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimerPath = targetPath;
  writeTimer = setTimeout(() => {
    const targetPath = writeTimerPath ?? dbPath();
    writeTimer = null;
    writeTimerPath = null;
    void enqueueWrite(true, targetPath);
  }, DEBOUNCE_MS);
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Record a change made through the store API: this row is rewritten by the next flush. */
function markDirty(name: string): void {
  dirtyNames.add(name);
}

/**
 * Serialise every persistable record, in slices that yield to the event loop,
 * and return the names whose payload differs from what was last committed.
 * This is what finds records mutated in place through getSession(), which no
 * store call announces.
 */
async function findChangedSessions(): Promise<Set<string>> {
  const changed = new Set<string>();
  let sliceStart = performance.now();
  for (const [name, record] of Object.entries(store.sessions)) {
    if (!isPersistableSessionRecord(record)) continue;
    const row = rowFromRecord(name, record);
    if (row && committedPayloads.get(name) !== row.payload) changed.add(name);
    if (performance.now() - sliceStart >= sweepSliceMs) {
      await yieldToEventLoop();
      sliceStart = performance.now();
    }
  }
  return changed;
}

/**
 * Persist what changed: upsert the changed rows and delete the removed ones in
 * one transaction. A normal flush touches only the sessions the store API marked
 * dirty. `sweep` additionally compares every record with its committed row, so
 * an in-place mutation is never lost -- the sweep is what an explicit
 * flushStore() (shutdown) and the periodic full check use.
 */
async function writeStoreToDisk(bestEffort: boolean, targetPath = dbPath(), forceSweep = false, requireWrite = false): Promise<void> {
  const resetEpoch = authorityResetEpoch;
  // Outside the best-effort catch on purpose: a test reaching the real store
  // must fail loudly, never be swallowed as a lost write.
  if (!hasWriteAuthority(targetPath)) {
    if (requireWrite) throw new Error('session store write authority unavailable');
    return;
  }
  const sweep = forceSweep || fullSweepRequested || Date.now() - lastFullSweepAt >= FULL_SWEEP_INTERVAL_MS;
  const drained = new Set<string>();
  try {
    const handle = writerHandle(targetPath);
    const swept = sweep ? await findChangedSessions() : new Set<string>();
    if (authorityResetEpoch !== resetEpoch) return;
    // A strict native-start barrier or yielding sweep must not commit after
    // another daemon took over the instance lock while findChangedSessions yielded.
    if (sweep) {
      if (!hasWriteAuthority(targetPath, Boolean(requireWrite))) {
        if (requireWrite) throw new Error('session store write authority changed before commit');
        return;
      }
    } else if (requireWrite && !hasWriteAuthority(targetPath)) {
      throw new Error('session store write authority changed before commit');
    }

    // From here to the commit nothing awaits: the rows reflect one instant, and a
    // mutation made while the sweep yielded is in `dirtyNames` and is included.
    const names = new Set<string>([...dirtyNames, ...swept]);
    for (const name of dirtyNames) drained.add(name);
    dirtyNames.clear();
    const upserts: SessionDbRow[] = [];
    const deletes: string[] = [];
    for (const name of names) {
      const record = store.sessions[name];
      if (record && isPersistableSessionRecord(record)) {
        const row = rowFromRecord(name, record);
        if (row && committedPayloads.get(name) !== row.payload) upserts.push(row);
      } else if (committedPayloads.has(name)) {
        deletes.push(name);
      }
    }
    if (sweep) {
      for (const name of committedPayloads.keys()) {
        if (names.has(name)) continue;
        const record = store.sessions[name];
        if (!record || !isPersistableSessionRecord(record)) deletes.push(name);
      }
    }
    if (upserts.length > 0 || deletes.length > 0) {
      // A row that stopped referring to a blob (identity edited) lets that blob go; so does a deleted row.
      let collectBlobs = false;
      for (const row of upserts) {
        const previous = committedPayloads.get(row.name);
        if (previous !== undefined) {
          const next = new Set(blobHashesOfPayload(row.payload));
          if (blobHashesOfPayload(previous).some((hash) => !next.has(hash))) collectBlobs = true;
        }
        if (row.blobs) row.blobs = row.blobs.filter((blob) => !knownBlobHashes.has(blob.hash));
      }
      const allowEmptyForCommit = allowEmptyStoreWrite || areClosedSessionRemovalsAuthorized(deletes);
      let committedDeletes = deletes;
      let refusedUnauthorizedDeletes = false;
      try {
        commitSessionChanges(handle, {
          upserts,
          deletes,
          allowEmpty: allowEmptyForCommit,
          markLegitimateEmpty: allowEmptyForCommit,
          collectBlobs,
        });
      } catch (error) {
        if (!(error instanceof EmptyStoreRefusal) || upserts.length > 0) {
          throw error;
        }
        const authorizedDeletes = deletes.filter((name) => isClosedSessionRemovalAuthorized(name));
        if (authorizedDeletes.length === 0 || authorizedDeletes.length === deletes.length) {
          throw error;
        }
        // Mixed delete batch hit empty-store protection: commit only the
        // confirmed-closed removals while keeping unauthorized rows on disk.
        commitSessionChanges(handle, {
          upserts,
          deletes: authorizedDeletes,
          allowEmpty: false,
          markLegitimateEmpty: false,
          collectBlobs,
        });
        committedDeletes = authorizedDeletes;
        refusedUnauthorizedDeletes = true;
      }
      for (const row of upserts) {
        committedPayloads.set(row.name, row.payload);
        for (const blob of row.blobs ?? []) knownBlobHashes.add(blob.hash);
      }
      for (const name of committedDeletes) {
        committedPayloads.delete(name);
        revokeClosedSessionRemovalAuthorization(name);
      }
      if (collectBlobs || committedDeletes.length > 0) {
        knownBlobHashes = listSessionBlobHashes(handle);
        pruneBlobTexts();
      }
      // Rows that shrank leave free pages behind (and in every snapshot): compact once, at most every 10 minutes.
      if (Date.now() - lastVacuumCheckAt >= 10 * 60_000) {
        lastVacuumCheckAt = Date.now();
        const compacted = vacuumSessionDbIfFragmented(handle);
        if (compacted.vacuumed) logger.info({ freedBytes: compacted.freeBytes }, 'Session database compacted');
      }
      allowEmptyStoreWrite = false;
      scheduleCompatExport(targetPath);
      if (refusedUnauthorizedDeletes) {
        logger.error({ targetPath, sessions: committedPayloads.size }, 'Refusing to overwrite a non-empty session store with an empty snapshot');
      }
    }
    pruneClosedSessionRemovalAuthorizations((name) => committedPayloads.has(name) || Boolean(store.sessions[name]));
    if (sweep) { lastFullSweepAt = Date.now(); fullSweepRequested = false; }
    maybeStartSnapshot(handle, targetPath);
  } catch (error) {
    if (error instanceof EmptyStoreRefusal) {
      logger.error({ targetPath, sessions: committedPayloads.size }, 'Refusing to overwrite a non-empty session store with an empty snapshot');
      if (!requireWrite) return;
    }
    // Nothing was committed: keep the rows dirty so the next flush retries them.
    for (const name of drained) dirtyNames.add(name);
    if (sweep) fullSweepRequested = true;
    if (!bestEffort) throw error;
    // Tests may tear down temp HOME dirs while a debounced write is pending.
    // Losing that best-effort write is fine; a later flush/load will recreate it.
  }
}

function clearCredentialScrubRetry(): void {
  if (scrubRetryTimer) {
    clearTimeout(scrubRetryTimer);
    scrubRetryTimer = null;
  }
  scrubRetryTargetPath = null;
  scrubRetryAttempts = 0;
  lastScrubRetryAttemptAt = 0;
  uncertifiedSnapshotWarnedForPath = null;
}

function scheduleCredentialScrubRetry(targetPath: string, fromFlush = false): void {
  if (scrubRetryTimer || scrubRetryInFlight) return;
  if (scrubRetryAttempts >= MAX_CREDENTIAL_SCRUB_AUTO_RETRIES) {
    if (!fromFlush) return;
    const cooldownMs = scrubRetryDelayOverrideMs ?? CREDENTIAL_SCRUB_RETRY_DELAYS_MS[CREDENTIAL_SCRUB_RETRY_DELAYS_MS.length - 1];
    if (Date.now() - lastScrubRetryAttemptAt < cooldownMs) return;
  }
  const delayMs = scrubRetryDelayOverrideMs
    ?? CREDENTIAL_SCRUB_RETRY_DELAYS_MS[Math.min(scrubRetryAttempts, CREDENTIAL_SCRUB_RETRY_DELAYS_MS.length - 1)];
  scrubRetryTargetPath = targetPath;
  scrubRetryTimer = setTimeout(() => {
    const scheduledPath = scrubRetryTargetPath ?? dbPath();
    scrubRetryTimer = null;
    scrubRetryTargetPath = null;
    void enqueueCredentialScrubRetry(scheduledPath);
  }, delayMs);
  scrubRetryTimer.unref?.();
}

function enqueueCredentialScrubRetry(targetPath: string): Promise<void> {
  if (scrubRetryInFlight) return scrubRetryInFlight;
  let shouldReschedule = false;
  const queued = writeQueue.then(
    () => { shouldReschedule = runCredentialScrubRetry(targetPath); },
    () => { shouldReschedule = runCredentialScrubRetry(targetPath); },
  );
  const tracked = queued.finally(() => {
    if (scrubRetryInFlight === tracked) scrubRetryInFlight = null;
    if (shouldReschedule && hasWriteAuthority(targetPath) && dbPath() === targetPath && (!writerDb || writerDb.path === targetPath)) {
      scheduleCredentialScrubRetry(targetPath);
    }
  });
  scrubRetryInFlight = tracked;
  writeQueue = tracked.catch(() => {});
  return tracked;
}

function runCredentialScrubRetry(targetPath: string): boolean {
  if (!hasWriteAuthority(targetPath)) return false;
  if (dbPath() !== targetPath) return false;
  if (writerDb && writerDb.path !== targetPath) return false;
  lastScrubRetryAttemptAt = Date.now();
  const handle = writerHandle(targetPath);
  if (readSessionDbMeta(handle, SESSION_DB_META_TRANSPORT_CREDENTIAL_SCRUB) === 'done') {
    uncertifiedSnapshotWarnedForPath = null;
    scrubRetryAttempts = 0;
    return false;
  }
  try {
    scrubTransportHookCredentialRows(handle);
  } catch {
    /* remain uncertified; bounded retry rescheduled after releasing scrubRetryInFlight */
  }
  if (readSessionDbMeta(handle, SESSION_DB_META_TRANSPORT_CREDENTIAL_SCRUB) === 'done') {
    uncertifiedSnapshotWarnedForPath = null;
    scrubRetryAttempts = 0;
    maybeStartSnapshot(handle, targetPath);
    return false;
  }
  scrubRetryAttempts += 1;
  return true;
}

/** Test seams: inspect automatic retry count and execute any scheduled credential-scrub retry immediately. */
export function credentialScrubRetryAttemptsForTests(): number {
  return scrubRetryAttempts;
}

export async function waitForCredentialScrubRetryForTests(): Promise<void> {
  if (scrubRetryInFlight) {
    await scrubRetryInFlight;
  }
  if (scrubRetryTimer) {
    const targetPath = scrubRetryTargetPath ?? dbPath();
    clearTimeout(scrubRetryTimer);
    scrubRetryTimer = null;
    scrubRetryTargetPath = null;
    await enqueueCredentialScrubRetry(targetPath);
  }
}

/**
 * A consistent online snapshot of the database, at most once per interval, the
 * newest few kept. Replaces the five whole-file copies the JSON store rotated
 * on every flush. Debounced writes do not wait for the copy; an explicit
 * flushStore() drains it before returning so lifecycle teardown is deterministic.
 */
function maybeStartSnapshot(handle: SessionDbHandle, targetPath: string): void {
  if (backupInFlight || committedPayloads.size === 0) return;
  if (readSessionDbMeta(handle, SESSION_DB_META_TRANSPORT_CREDENTIAL_SCRUB) !== 'done') {
    // Never block normal flushes with synchronous VACUUM or blocking wal_checkpoint(TRUNCATE);
    // keep physical snapshots gated until the decoupled bounded retry certifies SCRUB_DONE.
    if (uncertifiedSnapshotWarnedForPath !== targetPath) {
      uncertifiedSnapshotWarnedForPath = targetPath;
      logger.warn({ targetPath }, 'Skipping session database snapshot until transport credential scrub and compaction complete');
    }
    scheduleCredentialScrubRetry(targetPath, true);
    return;
  }
  if (lastBackupAt === 0) {
    try { lastBackupAt = statSync(`${targetPath}.bak.1`).mtimeMs; } catch { lastBackupAt = 1; }
  }
  if (Date.now() - lastBackupAt < backupIntervalMs) return;
  lastBackupAt = Date.now();
  const temporary = `${targetPath}${SESSION_DB_BACKUP_TMP_SUFFIX}`;
  const inFlight: Promise<void> = (async () => {
    try {
      await rm(temporary, { force: true });
      await snapshotSessionDb(handle, temporary);
      for (let index = SESSION_DB_BACKUP_COUNT; index >= 2; index -= 1) {
        try { await rename(`${targetPath}.bak.${index - 1}`, `${targetPath}.bak.${index}`); } catch { /* absent */ }
      }
      await rename(temporary, `${targetPath}.bak.1`);
    } catch (error) {
      logger.warn({ err: error, targetPath }, 'Session store snapshot failed');
      await rm(temporary, { force: true }).catch(() => {});
    }
  })().finally(() => { if (backupInFlight === inFlight) backupInFlight = null; });
  backupInFlight = inFlight;
}

// --- sessions.json compatibility export (shared/session-store-compat.ts) -------------------------
// Write-only: nothing in this build ever reads it back except the one-time migration. It is
// built from the payloads already committed to the database (string concatenation, no
// re-stringify) and written by a persistent worker thread, atomically (tmp + rename), with
// no rotation, so the main thread pays only for handing the strings over.

interface CompatExportJob { path: string; tmp: string; head: string; parts: string[]; tail: string }

const COMPAT_WORKER_SOURCE = `
  const { parentPort } = require('node:worker_threads');
  const fs = require('node:fs');
  parentPort.on('message', (job) => {
    try {
      fs.writeFileSync(job.tmp, job.head + job.parts.join(',') + job.tail, { flag: 'wx', mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(job.tmp, 0o600);
      fs.renameSync(job.tmp, job.path);
      parentPort.postMessage({ id: job.id, ok: true });
    } catch (error) {
      try { fs.unlinkSync(job.tmp); } catch (_) { /* never created */ }
      parentPort.postMessage({ id: job.id, ok: false, error: String(error && error.message || error) });
    }
  });
`;

/** Observability for tests and the perf bench: exports completed and the main-thread cost of the last one. */
const compatExportStats = { completed: 0, lastMainThreadMs: 0 };
export function sessionsJsonCompatExportStatsForTests(): { completed: number; lastMainThreadMs: number } {
  return { ...compatExportStats };
}

let compatWorker: Worker | null = null;
let compatJobSeq = 0;
const compatJobs = new Map<number, (result: { ok: boolean; error?: string }) => void>();

function settleCompatJobs(result: { ok: boolean; error?: string }): void {
  for (const settle of compatJobs.values()) settle(result);
  compatJobs.clear();
}

/** The worker keeps the process alive exactly while an export is in flight (a flush awaiting it must not be cut off), never otherwise. */
function releaseCompatWorkerIfIdle(worker: Worker): void {
  if (compatJobs.size === 0) worker.unref();
}

function compatWorkerRun(job: CompatExportJob): Promise<{ ok: boolean; error?: string }> {
  if (!compatWorker) {
    // execArgv: [] -- the worker must not inherit `--input-type=module` / `--import tsx` from a parent started with them.
    const worker = new Worker(COMPAT_WORKER_SOURCE, { eval: true, execArgv: [] });
    worker.on('message', (message: { id: number; ok: boolean; error?: string }) => {
      const settle = compatJobs.get(message.id);
      compatJobs.delete(message.id);
      settle?.(message);
      releaseCompatWorkerIfIdle(worker);
    });
    // Only the CURRENT worker's death fails the jobs in flight. A worker that was already replaced
    // (a reset terminates it, and its 'exit' arrives later) has nothing left in the job table, and
    // settling "all jobs" from its late event failed the NEXT worker's export -- an export that was
    // then never written (intermittent ENOENT on sessions.json under load).
    worker.on('error', (error) => {
      if (compatWorker !== worker) return;
      compatWorker = null;
      settleCompatJobs({ ok: false, error: String(error?.message ?? error) });
    });
    worker.on('exit', () => {
      if (compatWorker !== worker) return;
      compatWorker = null;
      settleCompatJobs({ ok: false, error: 'compat export worker exited' });
    });
    // AFTER the listeners: adding a 'message' listener re-refs the port, and a ref'd worker keeps the process alive.
    worker.unref(); // never keeps the daemon, a cli process or a test process alive
    compatWorker = worker;
  }
  const id = ++compatJobSeq;
  return new Promise((resolve) => {
    compatJobs.set(id, resolve);
    compatWorker!.ref(); // in flight: do not let the process exit under a pending flush
    compatWorker!.postMessage({ id, ...job });
  });
}

/** Ask for an export: coalesced to at most one per interval, and only ever after committed changes. */
function scheduleCompatExport(targetPath: string, immediate = false): void {
  if (!isSessionsJsonCompatExportEnabled()) return;
  compatExportPending = true;
  if (compatExportTimer) return;
  const wait = immediate ? 0 : Math.max(0, lastCompatExportAt + SESSIONS_JSON_COMPAT_EXPORT_MIN_INTERVAL_MS - Date.now());
  compatExportTimer = setTimeout(() => {
    compatExportTimer = null;
    void runCompatExport(targetPath);
  }, wait);
  compatExportTimer.unref?.();
}

let lastCompatSkipWarnAt = 0;

/** Serialize one row for sessions.json compatibility export: inline blob refs and never expose hookCredential. */
function compatSerializePayload(name: string, payload: string): string | null {
  const hasBlobs = hasGenericBlobRefs(payload);
  const hasHookCredential = payload.includes(SESSION_HOOK_CREDENTIAL_MARKER);
  if (!hasBlobs && !hasHookCredential) return payload;
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    const record = hasBlobs
      ? hydrateSessionRecord(parsed, (hash) => blobTextByHash.get(hash))
      : { ...parsed };
    delete record[SESSION_HOOK_CREDENTIAL_FIELD];
    return JSON.stringify(record);
  } catch (error) {
    logger.warn({ err: error, session: name }, 'sessions.json compatibility export: row kept as stored');
    return hasHookCredential ? null : payload;
  }
}

function runCompatExport(targetPath: string): Promise<void> {
  const run = async (): Promise<void> => {
    if (!compatExportPending) return;
    try {
      if (!isSessionsJsonCompatExportEnabled()) { compatExportPending = false; return; }
      // Same ownership as any other write (a process that lost the lock must not touch the file),
      // without a second process-identity probe: the database write it follows already ran one.
      if (!hasWriteAuthority(targetPath, false)) return;
      // The database this export was scheduled for must have imported sessions.json (see legacyImportDone).
      // Read from the live writer connection at run time, never from a flag captured when it was scheduled;
      // the load that completes the import schedules it again.
      if (!legacyImportDone(writerDb && writerDb.path === targetPath ? writerDb : null)) {
        compatExportPending = false;
        logger.debug({ targetPath }, 'sessions.json compatibility export skipped: the legacy import is not done, the file is left untouched');
        return;
      }
      // Bound to the store this export was scheduled for, exactly like every other write:
      // HOME rotates between test workers and a late export must never land in the next one.
      const jsonPath = join(dirname(targetPath), LEGACY_JSON_FILE);
      assertNotRealImcodesPathInTests(jsonPath, LEGACY_JSON_FILE);
      compatExportPending = false;
      lastCompatExportAt = Date.now();
      const mainStart = performance.now();
      const parts: string[] = [];
      let estimatedBytes = 0;
      for (const [name, payload] of committedPayloads) {
        // Rows carry large fields by reference; older readers expect them inline. The identity prompt and
        // hookCredential are never exported to sessions.json.
        const serialized = compatSerializePayload(name, payload);
        if (serialized === null) continue;
        parts.push(`${JSON.stringify(name)}:${serialized}`);
        estimatedBytes += serialized.length;
      }
      if (estimatedBytes > SESSIONS_JSON_COMPAT_EXPORT_MAX_BYTES) {
        // The file is write-only for older builds; past the budget the main thread is worth more than a fresher copy of it.
        if (Date.now() - lastCompatSkipWarnAt >= 60_000) {
          lastCompatSkipWarnAt = Date.now();
          logger.warn({ estimatedBytes, budgetBytes: SESSIONS_JSON_COMPAT_EXPORT_MAX_BYTES }, 'sessions.json compatibility export skipped: over its size budget');
        }
        return;
      }
      const marker = JSON.stringify({
        format: SESSIONS_JSON_COMPAT_EXPORT_FORMAT_VERSION,
        source: SESSION_DB_FILE,
        note: 'write-only compatibility copy for older builds; the database is the source of truth and this file is never read back',
      });
      const pending = compatWorkerRun({
        path: jsonPath,
        tmp: `${jsonPath}.${process.pid}.${randomUUID()}.tmp`,
        head: `{"version":${SESSION_STORE_DISK_VERSION},"${SESSIONS_JSON_COMPAT_EXPORT_MARKER_KEY}":${marker},"sessions":{`,
        parts,
        tail: '}}',
      });
      compatExportStats.lastMainThreadMs = performance.now() - mainStart; // building + handing over; the write is in the worker
      const result = await pending;
      if (result.ok) compatExportStats.completed += 1;
      if (!result.ok) {
        compatExportPending = true; // retry on the next flush
        logger.warn({ error: result.error, jsonPath }, 'sessions.json compatibility export failed');
      }
    } catch (error) {
      logger.warn({ err: error }, 'sessions.json compatibility export failed');
    }
  };
  compatExportChain = compatExportChain.then(run, run);
  return compatExportChain;
}

/** Upper bound on waiting for an earlier load's export before migrating (a hung disk must not hang startup). */
const COMPAT_EXPORT_SETTLE_TIMEOUT_MS = 3_000;

async function settleCompatExportBeforeMigration(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      compatExportChain,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, COMPAT_EXPORT_SETTLE_TIMEOUT_MS); timer.unref?.(); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Shutdown / explicit flush: export what is pending now instead of waiting for the interval. */
async function flushCompatExport(targetPath: string): Promise<void> {
  if (compatExportTimer) { clearTimeout(compatExportTimer); compatExportTimer = null; }
  if (compatExportPending) await runCompatExport(targetPath);
  else await compatExportChain;
}

function resetCompatExportForTests(): void {
  if (compatExportTimer) clearTimeout(compatExportTimer);
  compatExportTimer = null;
  compatExportPending = false;
  lastCompatExportAt = 0;
  compatExportChain = Promise.resolve();
  compatExportStats.completed = 0;
  compatExportStats.lastMainThreadMs = 0;
  const worker = compatWorker;
  compatWorker = null;
  settleCompatJobs({ ok: false, error: 'reset' });
  void worker?.terminate();
}

/** Test seam: resolves when every requested export has been written. */
registerMemoryProbe('sessionStore', () => {
  let payloadBytes = 0;
  for (const payload of committedPayloads.values()) payloadBytes += payload.length;
  let blobChars = 0;
  for (const text of blobTextByHash.values()) blobChars += text.length;
  return { rows: committedPayloads.size, payloadBytes, blobs: blobTextByHash.size, blobChars, inMemorySessions: Object.keys(store.sessions).length, dirtyNames: dirtyNames.size };
});

/** Test seam: what the next sweep / export has to serialise and compare (the committed row payloads), and the distinct blobs held. */
export function sessionStoreCommittedBytesForTests(): { payloadBytes: number; rows: number; blobs: number } {
  let payloadBytes = 0;
  for (const payload of committedPayloads.values()) payloadBytes += payload.length;
  return { payloadBytes, rows: committedPayloads.size, blobs: blobTextByHash.size };
}

export async function waitForCompatExportForTests(): Promise<void> {
  if (compatExportTimer) { clearTimeout(compatExportTimer); compatExportTimer = null; await runCompatExport(dbPath()); }
  await compatExportChain;
}

/** Test seam: the writer connection (null before the first write-authorised load). */
export function sessionStoreWriterConnectionForTests(): SessionDbHandle['db'] | null {
  return writerDb?.db ?? null;
}

/** Test seam: resolves when a started snapshot has finished. */
export async function waitForSessionStoreSnapshotForTests(): Promise<void> {
  await waitForSessionStoreSnapshot();
}

/**
 * Test seam: deterministic teardown barrier. Invalidates pending startup probes,
 * cancels any un-fired debounced write timer, waits for queued SQLite writes and
 * credential-scrub retries, then drains compatibility exports and snapshots so
 * reset/temp-dir removal cannot race background writers.
 */
export async function drainSessionStoreForTests(): Promise<void> {
  startupProbeGeneration += 1;
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  writeTimerPath = null;
  if (pendingWrite) await pendingWrite.catch(() => undefined);
  await writeQueue;
  if (scrubRetryInFlight) await scrubRetryInFlight.catch(() => undefined);
  if (scrubRetryTimer) {
    clearTimeout(scrubRetryTimer);
    scrubRetryTimer = null;
    scrubRetryTargetPath = null;
  }
  await waitForCompatExportForTests().catch(() => undefined);
  await waitForSessionStoreSnapshotForTests().catch(() => undefined);
}

async function waitForSessionStoreSnapshot(): Promise<void> {
  // A snapshot cannot normally start another snapshot, but loop so a caller
  // remains correct if that invariant changes while a backup is completing.
  while (backupInFlight) await backupInFlight;
}

function enqueueWrite(bestEffort: boolean, targetPath = dbPath(), forceSweep = false, requireWrite = false): Promise<void> {
  const queued = writeQueue.then(
    () => writeStoreToDisk(bestEffort, targetPath, forceSweep, requireWrite),
    () => writeStoreToDisk(bestEffort, targetPath, forceSweep, requireWrite),
  );
  const tracked = queued.finally(() => {
    if (pendingWrite === tracked) pendingWrite = null;
  });
  pendingWrite = tracked;
  writeQueue = tracked.catch(() => {});
  return tracked;
}

async function drainPendingWritesForRead(): Promise<void> {
  if (writeTimer) {
    const targetPath = writeTimerPath ?? dbPath();
    clearTimeout(writeTimer);
    writeTimer = null;
    writeTimerPath = null;
    void enqueueWrite(true, targetPath);
  }
  if (pendingWrite) await pendingWrite.catch(() => {});
  await writeQueue;
}

/**
 * Object.values() on a ~300-key dictionary costs ~27 us and listSessions is
 * called constantly; the values array is rebuilt only when the key set or a
 * record object changes (upsert/remove replace records; load/prune replace the
 * whole map, which the identity check catches). Callers always receive a copy.
 */
let sessionValuesCache: { sessions: Record<string, SessionRecord>; values: SessionRecord[] } | null = null;

function sessionValues(): SessionRecord[] {
  if (!sessionValuesCache || sessionValuesCache.sessions !== store.sessions) {
    sessionValuesCache = { sessions: store.sessions, values: Object.values(store.sessions) };
  }
  return sessionValuesCache.values;
}

export function getSession(name: string): SessionRecord | undefined {
  return store.sessions[name];
}

function isUsableSessionIdentity(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function createSessionInstanceId(): string {
  return randomUUID();
}

export function createRuntimeEpoch(): string {
  return randomUUID();
}

function didRuntimeAuthorityChange(existing: SessionRecord, incoming: SessionRecord): boolean {
  if (incoming.runtimeType && existing.runtimeType && incoming.runtimeType !== existing.runtimeType) return true;

  // A pane/provider route is the concrete runtime authority exposed by the
  // current process and transport implementations. A newly discovered or
  // changed handle therefore creates a new epoch; metadata-only writes do not.
  if (incoming.paneId && incoming.paneId !== existing.paneId) return true;
  if (incoming.providerSessionId && incoming.providerSessionId !== existing.providerSessionId) return true;

  // tmux respawn-pane retains its pane id. The restart counter is the explicit
  // authority-replacement signal for that path.
  if (incoming.restarts > existing.restarts) return true;
  return false;
}

export function upsertSession(record: SessionRecord): void {
  revokeClosedSessionRemovalAuthorization(record.name);
  const existing = store.sessions[record.name];
  // Sticky execution-clone marker (P0). `upsertSession` REPLACES the whole
  // record, but incidental record rebuilds — sub-session launch, provider-id
  // capture by watchers, model/state/quota refresh, server→daemon reconcile —
  // construct a fresh SessionRecord and OMIT `executionCloneMetadata`. Without
  // this guard the clone loses its `kind: execution_clone` marker right after
  // launch, which silently disables the health-poller skip, the GC sweep, the
  // per-run cap count, the daemon→server identity scrub, and destroy authz.
  // Preserve the marker from the existing clone record when the incoming record
  // omits it. Legitimate metadata mutations (completedAt / cleanupState /
  // destroyRequestedAt) pass the field explicitly and still overwrite; nothing
  // demotes a clone except destroy (`removeSession`), so preserve-if-omitted is
  // safe and is the single robust fix across every upsert site.
  const executionCloneMetadata = record.executionCloneMetadata
    ?? (existing?.executionCloneMetadata?.kind === EXECUTION_CLONE_KIND
      ? existing.executionCloneMetadata
      : undefined);
  // The pair-created marker is sticky for the same reason: incidental rebuilds omit it.
  const pairCreatedMetadata = record.pairCreatedMetadata ?? existing?.pairCreatedMetadata;
  // The native-agent fence demand is sticky exactly like the clone marker: an
  // incidental rebuild that omits it must not silently re-open native agents.
  const normalizedError = record.state === 'error' && typeof record.error === 'string' && record.error.trim()
    ? record.error.trim()
    : undefined;
  // The store, not an incoming rebuild/sync payload, owns logical identity.
  // Persisted hydration bypasses upsert and keeps its stored id; every truly
  // absent name is therefore a new logical instance even if a stale caller
  // accidentally carries the deleted record's old id.
  const sessionInstanceId = existing?.sessionInstanceId
    ?? (isMarkedSessionLaunchIdentity(record) && isUsableSessionIdentity(record.sessionInstanceId)
      ? record.sessionInstanceId
      : createSessionInstanceId());
  const sameInstanceExisting = existing && existing.sessionInstanceId === sessionInstanceId ? existing : undefined;
  const incomingTransportConfigVersion = typeof record.transportConfigVersion === 'number' && Number.isFinite(record.transportConfigVersion)
    ? record.transportConfigVersion
    : undefined;
  const existingTransportConfigVersion = sameInstanceExisting
    && typeof sameInstanceExisting.transportConfigVersion === 'number'
    && Number.isFinite(sameInstanceExisting.transportConfigVersion)
    ? sameInstanceExisting.transportConfigVersion
    : undefined;
  // Transport relaunches and incidental SessionRecord rebuilds reconstruct the
  // record from scratch while carrying `transportConfig`, omitting
  // `transportConfigVersion`. Keep the applied version sticky across the same
  // session instance so late stale server frames remain fenced after relaunch.
  const transportConfigVersion = incomingTransportConfigVersion !== undefined && existingTransportConfigVersion !== undefined
    ? Math.max(incomingTransportConfigVersion, existingTransportConfigVersion)
    : (incomingTransportConfigVersion ?? existingTransportConfigVersion);
  const staleIncomingTransportConfig = sameInstanceExisting !== undefined
    && incomingTransportConfigVersion !== undefined
    && existingTransportConfigVersion !== undefined
    && incomingTransportConfigVersion < existingTransportConfigVersion;
  const runtimeAuthorityChanged = existing ? didRuntimeAuthorityChange(existing, record) : false;
  const runtimeEpoch = !existing
    ? isMarkedSessionLaunchIdentity(record) && isUsableSessionIdentity(record.runtimeEpoch)
      ? record.runtimeEpoch
      : createRuntimeEpoch()
    : isUsableSessionIdentity(record.runtimeEpoch)
    && record.runtimeEpoch !== existing.runtimeEpoch
    ? record.runtimeEpoch
    : !runtimeAuthorityChanged && isUsableSessionIdentity(existing.runtimeEpoch)
      ? existing.runtimeEpoch
      : createRuntimeEpoch();
  const nativeAgentFenceRequired = [record.nativeAgentFenceRequired, existing?.nativeAgentFenceRequired]
    .find((marker) => marker?.sessionInstanceId === sessionInstanceId);
  // A launch-fence proof survives only for the exact instance AND epoch it was
  // decided for; any other value is dropped rather than carried forward.
  const nativeAgentLaunchFence = [record.nativeAgentLaunchFence, existing?.nativeAgentLaunchFence]
    .find((proof) => proof?.sessionInstanceId === sessionInstanceId && proof.runtimeEpoch === runtimeEpoch);
  const { nativeAgentFenceRequired: _requestedMarker, nativeAgentLaunchFence: _requestedProof, ...incoming } = record;
  const sameAgyRoute = record.agentType === AGY_SDK_PROVIDER_ID
    && existing?.agentType === AGY_SDK_PROVIDER_ID
    && !!record.providerSessionId && record.providerSessionId === existing.providerSessionId;
  // A metadata rebuild must never resurrect an unused proof after native start
  // or erase its learned id. A new/fresh route is a different conversation.
  const agyResumeId = sameAgyRoute ? record.providerResumeId || existing.providerResumeId : record.providerResumeId;
  const agyNativeSessionState = record.agentType === AGY_SDK_PROVIDER_ID
    ? agyResumeId || (sameAgyRoute && existing.agyNativeSessionState === AGY_NATIVE_SESSION_STATE.STARTED)
      ? AGY_NATIVE_SESSION_STATE.STARTED
      : record.agyNativeSessionState ?? (sameAgyRoute ? existing.agyNativeSessionState : undefined)
    : undefined;
  const incomingHookCredDesc = Object.getOwnPropertyDescriptor(record, 'hookCredential');
  const explicitClearHookCred = Boolean(incomingHookCredDesc) && record.hookCredential === undefined;
  const resolvedTransportHookCred = explicitClearHookCred
    ? undefined
    : (typeof record.hookCredential === 'string' && record.hookCredential.length > 0
      ? record.hookCredential
      : (existing && isTransportSessionRecord(existing as unknown as Record<string, unknown>) && existing.hookCredential
        ? existing.hookCredential
        : undefined));
  const nextSessionRecord: SessionRecord = {
    ...incoming,
    ...(staleIncomingTransportConfig ? { transportConfig: sameInstanceExisting.transportConfig } : {}),
    ...(transportConfigVersion !== undefined ? { transportConfigVersion } : {}),
    // Privacy cannot be erased by a metadata rebuild that omits the flag.
    ...(isIncognitoSession(existing) || isIncognitoSession(record) ? { incognito: true } : {}),
    ...(record.agentType === AGY_SDK_PROVIDER_ID ? { providerResumeId: agyResumeId, agyNativeSessionState } : {}),
    sessionInstanceId,
    runtimeEpoch,
    ...(nativeAgentFenceRequired ? { nativeAgentFenceRequired } : {}),
    ...(nativeAgentLaunchFence ? { nativeAgentLaunchFence } : {}),
    ...(normalizedError ? { error: normalizedError } : { error: undefined }),
    ...(executionCloneMetadata !== undefined ? { executionCloneMetadata } : {}),
    ...(pairCreatedMetadata !== undefined ? { pairCreatedMetadata } : {}),
    updatedAt: Date.now(),
  };
  if (explicitClearHookCred) {
    delete nextSessionRecord.hookCredential;
  } else if (resolvedTransportHookCred && incomingHookCredDesc?.enumerable !== true) {
    Object.defineProperty(nextSessionRecord, 'hookCredential', {
      value: resolvedTransportHookCred,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }
  store.sessions[record.name] = nextSessionRecord;
  setSessionIncognito(record.name, isIncognitoSession(store.sessions[record.name]));
  sessionValuesCache = null;
  markDirty(record.name);
  scheduleWrite();
}

export type SessionRemoveListener = (sessionName: string) => void;
const sessionRemoveListeners = new Set<SessionRemoveListener>();

export function onSessionRemoved(listener: SessionRemoveListener): () => void {
  sessionRemoveListeners.add(listener);
  return () => {
    sessionRemoveListeners.delete(listener);
  };
}

export function removeSession(name: string): void {
  delete store.sessions[name];
  sessionValuesCache = null;
  markDirty(name);
  scheduleWrite();
  for (const listener of sessionRemoveListeners) {
    try {
      listener(name);
    } catch (err) {
      logger.warn({ err, sessionName: name }, 'Session remove listener threw');
    }
  }
}

export function listSessions(projectName?: string): SessionRecord[] {
  const all = sessionValues();
  return projectName ? all.filter((s) => s.projectName === projectName) : all.slice();
}

/** Find a session by its provider session ID (for transport sessions). */
export function findSessionByProviderSessionId(providerSessionId: string): SessionRecord | undefined {
  return sessionValues().find((s) => s.providerSessionId === providerSessionId);
}

/**
 * Apply a canonical provider limit signal to one session.
 *
 * The ONLY writer of `providerLimit`. Routing every adapter through one
 * mutator is what makes "a limit can only come from provider-native evidence"
 * checkable: there is a single place to audit rather than one per provider.
 *
 * Returns true when the stored state changed, so a caller can emit a
 * notification exactly once instead of on every repeated signal -- providers
 * re-send the same rate-limit event freely, and one notification per event
 * would be a storm.
 */
/**
 * What a signal does to a record's stored limit. PURE -- no store access.
 *
 * Extracted so the store mutator and any caller that must fold the limit into a
 * WHOLE-RECORD write share one decision. Two implementations would be two
 * answers, and the one that ran last would win silently.
 */
export function resolveProviderLimitUpdate(
  previous: DelegationLimitState | undefined,
  signal: ProviderLimitSignal | null | undefined,
  nowMs: number,
): { changed: false } | { changed: true; value: DelegationLimitState | undefined } {
  const observation = observeProviderLimitSignal(signal, nowMs);

  if (observation.kind === 'noEvidence') {
    // Neither sets nor clears. An unrecognised, low-confidence, or merely
    // WARNING signal must not un-limit an account that is still being refused.
    return { changed: false };
  }
  if (observation.kind === 'healthy') {
    return previous === undefined ? { changed: false } : { changed: true, value: undefined };
  }

  const next = observation.state;
  // Re-observing an ALREADY ACTIVE limit is not a change. Without this the
  // limit's own clock would restart on every repeated event and the window
  // would never expire.
  if (previous
    && isDelegationLimitActive(previous, nowMs)
    && previous.reason === next.reason
    && previous.retryAt === next.retryAt) {
    return { changed: false };
  }
  return { changed: true, value: next };
}

/**
 * Apply a canonical provider limit signal onto a record IN PLACE.
 *
 * Used by whole-record writers, which must fold the limit into the SAME object
 * they are about to persist. Applying it to the store separately and then
 * upserting a record snapshotted beforehand silently reverted the limit --
 * `quotaMeta` and `limitSignal` arrive on one `SessionInfoUpdate`, so the very
 * event that reported a refusal also carried the display field whose write
 * erased it. The failure was invisible: the store briefly held the right value.
 *
 * Returns true when the record changed.
 */
export function mergeProviderLimitSignal(
  record: { providerLimit?: DelegationLimitState },
  signal: ProviderLimitSignal | null | undefined,
  nowMs = Date.now(),
): boolean {
  const update = resolveProviderLimitUpdate(record.providerLimit, signal, nowMs);
  if (!update.changed) return false;
  if (update.value === undefined) delete record.providerLimit;
  else record.providerLimit = update.value;
  return true;
}


export function updateSessionState(name: string, state: SessionState, error?: string): void {
  const s = store.sessions[name];
  if (!s) return;
  s.state = state;
  const normalizedError = state === 'error' && typeof error === 'string' && error.trim()
    ? error.trim()
    : undefined;
  if (normalizedError) s.error = normalizedError;
  else delete s.error;
  s.updatedAt = Date.now();
  markDirty(name);
  scheduleWrite();
}

export async function flushStore(options: { requireWrite?: boolean } = {}): Promise<void> {
  // A CLI stop/status process can import lifecycle.shutdown without ever
  // loading the daemon store or acquiring its lock. It must not flush the
  // initial empty in-memory value over the live daemon's sessions.
  if (!storeLoaded && !isUnderTestRunner()) {
    if (options.requireWrite) throw new Error('session store is not loaded');
    return;
  }
  const targetPath = writeTimerPath ?? dbPath();
  if (options.requireWrite && !hasWriteAuthority(targetPath)) throw new Error('session store write authority unavailable');
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
    writeTimerPath = null;
  }
  await enqueueWrite(false, targetPath, true, options.requireWrite);
  await flushCompatExport(targetPath);
  // flushStore() is the explicit lifecycle barrier used by shutdown and test
  // teardown. Do not return while the snapshot started by the write is still
  // touching the database or its temporary backup path.
  await waitForSessionStoreSnapshot();
}
