import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { assertNotRealImcodesPathInTests, isRealImcodesPath, isUnderTestRunner } from '../util/test-home-guard.js';
import { suppressSqliteExperimentalWarning } from '../util/suppress-sqlite-warning.js';
import logger from '../util/logger.js';
import {
  SESSION_IDENTITY_SCOPES,
  isCanonicalProjectIdentityKey,
  isLocalProjectIdentityOverrideKey,
  normalizeSessionIdentityContent,
  sessionIdentityContentError,
  sessionIdentityContentLength,
  truncateSessionIdentityForSync,
  type SessionIdentityProfile,
  type SessionIdentityScope,
} from '../../shared/session-identity.js';
import {
  SESSION_IDENTITY_HOOK_TOKEN_HEADER,
  SESSION_IDENTITY_REPORT_HOOK_PATH,
  SESSION_IDENTITY_WS,
} from '../../shared/session-identity-ws.js';
import {
  HOOK_SESSION_CREDENTIAL_ENV,
  hookCredentialHeaders,
} from '../../shared/hook-session-credential.js';
import { imcodesHomeDir, readLocalDaemonServerToken, resolveHookAuthority } from './hook-port.js';
import { isDaemonHostConfirmedShared } from './cli-control-state.js';
import { registerMemoryProbe } from './memory-probes.js';

const require = createRequire(import.meta.url);
suppressSqliteExperimentalWarning();
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

/**
 * Set once at daemon startup (lifecycle.ts, where the server WS connection
 * is available) so a local write can report itself to the server -- keeping
 * its metadata row (PROJECT/SESSION) or its content (USER) in step. Never
 * required for the write itself to succeed: the local write is already
 * durable by the time this fires, and a report that fails to send (daemon
 * offline) is simply caught up by the next MIGRATE/PUSH cycle or the next
 * write's report. Fire-and-forget by design -- this is not the daemon->server
 * HTTP path the owner rule eliminates, it is its WS replacement.
 */
export type SessionIdentityReportSender = (report: Record<string, unknown>) => void;
let reportSender: SessionIdentityReportSender | null = null;
export function setSessionIdentityReportSender(sender: SessionIdentityReportSender | null): void {
  reportSender = sender;
}
export function getSessionIdentityReportSender(): SessionIdentityReportSender | null {
  return reportSender;
}

const HOOK_IDENTITY_REPORT_TIMEOUT_MS = 1500;

async function forwardSessionIdentityReportViaHook(payload: Record<string, unknown>): Promise<void> {
  if (isUnderTestRunner() && isRealImcodesPath(imcodesHomeDir())) return;
  try {
    const resolution = await resolveHookAuthority();
    // Fail closed on legacy hook-port records with no verified owner identity so
    // server.json credentials and identity content are never sent to an unverified listener.
    if (!resolution.ok || !resolution.owner) return;
    const hookToken = readLocalDaemonServerToken();
    const sessionName = process.env.IMCODES_SESSION?.trim() || process.env.IMCODES_DAEMON_SESSION_NAME?.trim();
    const sessionCred = process.env[HOOK_SESSION_CREDENTIAL_ENV]?.trim();
    if (!hookToken && !(sessionName && sessionCred)) return;

    const body = JSON.stringify(payload);
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      ...(hookToken ? { [SESSION_IDENTITY_HOOK_TOKEN_HEADER]: hookToken } : {}),
      ...(sessionName && (sessionCred || !hookToken)
        ? { 'x-imcodes-session': sessionName, ...hookCredentialHeaders(process.env) }
        : {}),
    };

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const req = http.request({
        agent: false,
        hostname: '127.0.0.1',
        port: resolution.port,
        path: SESSION_IDENTITY_REPORT_HOOK_PATH,
        method: 'POST',
        headers,
      }, (res) => {
        res.resume();
        res.on('end', done);
        res.on('error', done);
      });
      req.setTimeout(HOOK_IDENTITY_REPORT_TIMEOUT_MS, () => {
        req.destroy();
        done();
      });
      req.on('error', done);
      req.write(body);
      req.end();
    });
  } catch {
    // Best-effort; local write already succeeded.
  }
}

async function dispatchReport(payload: Record<string, unknown>): Promise<void> {
  if (reportSender) {
    try {
      reportSender(payload);
    } catch {
      // Best-effort; the local write already succeeded.
    }
    return;
  }
  await forwardSessionIdentityReportViaHook(payload);
}

const STORE_FILE = 'session-identities.json';
const DB_FILE = 'session-identities.sqlite';
const WAL_SIZE_LIMIT_BYTES = 8 * 1024 * 1024;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const INCREMENTAL_VACUUM_PAGE_BUDGET = 64;
const WAL_TRUNCATE_RETRY_COOLDOWN_MS = 250;
const WAL_TRUNCATE_INITIAL_DELAY_MS = 150;
const WAL_TRUNCATE_STEADY_INTERVAL_MS = 5_000;

export type SessionIdentityProfileMeta = Omit<SessionIdentityProfile, 'content'>;

export interface SessionIdentityProfileKey {
  scope: SessionIdentityScope;
  scopeKey: string;
}

interface DiskProfile extends Omit<SessionIdentityProfile, 'content'> {
  content: string;
}

interface DiskStore {
  version: number;
  profiles: Record<string, DiskProfile>;
  /** Set once the one-time server->daemon content migration has run. */
  migratedAt?: number;
}

interface ProfileMetaRow {
  scope: SessionIdentityScope;
  scope_key: string;
  content_hash: string;
  revision: number;
  updated_at: number;
  source: 'web' | 'mcp';
  source_file: string | null;
}

interface ProfileRow extends ProfileMetaRow {
  content: string;
}

function rowToProfileMeta(row: ProfileMetaRow): SessionIdentityProfileMeta {
  return {
    scope: row.scope,
    scopeKey: row.scope_key,
    contentHash: row.content_hash,
    revision: row.revision,
    updatedAt: row.updated_at,
    source: row.source,
    ...(row.source_file ? { sourceFile: row.source_file } : {}),
  };
}

function rowToProfile(row: ProfileRow): SessionIdentityProfile {
  const sanitizedContent = stripProtectedCloudDocsFromUserIdentity(row.content).stripped;
  const effectiveHash = sanitizedContent === row.content
    ? row.content_hash
    : contentHash(sanitizedContent);
  return {
    ...rowToProfileMeta({
      ...row,
      content_hash: effectiveHash,
    }),
    content: sanitizedContent,
  };
}

export function localSessionIdentityStorePath(): string {
  return join(resolveImcodesHome(), STORE_FILE);
}

export function localSessionIdentityDbPath(): string {
  const envPath = process.env.IMCODES_SESSION_IDENTITIES_DB_PATH?.trim();
  if (envPath) return envPath;
  return join(resolveImcodesHome(), DB_FILE);
}

function contentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

import {
  CLOUD_DOC_ID_ATTR_RE,
  extractCloudDocIdsFromText,
  PROTECTED_CLOUD_DOC_SECTION_HEADING_RE,
  splitCloudDocXmlBlocks,
  stripProtectedCloudDocsFromUserIdentity,
} from '../../shared/session-identity-strip.js';

export {
  CLOUD_DOC_ID_ATTR_RE,
  extractCloudDocIdsFromText,
  PROTECTED_CLOUD_DOC_SECTION_HEADING_RE,
  splitCloudDocXmlBlocks,
  stripProtectedCloudDocsFromUserIdentity,
};
export const stripProtectedCloudDocsFromIdentity = stripProtectedCloudDocsFromUserIdentity;

const readStats = {
  loads: 0,
  cacheHits: 0,
  sharedLoads: 0,
  pkReads: 0,
  listScans: 0,
  metaScans: 0,
  walCheckpoints: 0,
};

registerMemoryProbe('identityStore', () => ({
  loads: readStats.loads,
  pkReads: readStats.pkReads,
  listScans: readStats.listScans,
  metaScans: readStats.metaScans,
  walCheckpoints: readStats.walCheckpoints,
  cachedBytes: 0,
}));

let activeDb: DatabaseSyncInstance | null = null;
let activeDbPath: string | null = null;
let pendingWalTruncatePath: string | null = null;
let lastWalTruncateAttemptAt = 0;
let walTruncateRetryTimer: ReturnType<typeof setTimeout> | null = null;
let walTruncateTimerAttempts = 0;

function clearWalMaintenanceTimer(): void {
  if (walTruncateRetryTimer) {
    clearTimeout(walTruncateRetryTimer);
    walTruncateRetryTimer = null;
  }
}

function clearWalMaintenanceState(): void {
  pendingWalTruncatePath = null;
  walTruncateTimerAttempts = 0;
  clearWalMaintenanceTimer();
}

function isLegacyJsonMigrated(db: DatabaseSyncInstance): boolean {
  const check = db.prepare(`SELECT value FROM session_identity_meta WHERE key = 'legacy_json_migrated'`).get() as { value: string } | undefined;
  return check?.value === '1';
}

function markLegacyJsonMigrated(db: DatabaseSyncInstance): void {
  db.prepare(`INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES ('legacy_json_migrated', '1')`).run();
}

function migrateLegacyJson(db: DatabaseSyncInstance): void {
  if (isLegacyJsonMigrated(db)) return;

  const jsonPath = localSessionIdentityStorePath();
  if (!existsSync(jsonPath)) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!isLegacyJsonMigrated(db)) {
        markLegacyJsonMigrated(db);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return;
  }

  let raw: string;
  try {
    raw = readFileSync(jsonPath, 'utf8');
  } catch (err) {
    logger.warn({ err, jsonPath }, 'Could not read legacy session-identities.json for migration');
    throw err;
  }

  readStats.loads += 1;

  let parsed: Partial<DiskStore>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!isLegacyJsonMigrated(db)) {
        markLegacyJsonMigrated(db);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    if (isLegacyJsonMigrated(db)) {
      db.exec('COMMIT');
      return;
    }
    if (parsed && typeof parsed === 'object' && parsed.profiles && typeof parsed.profiles === 'object') {
      const insert = db.prepare(`
        INSERT OR REPLACE INTO session_identity_profiles
          (scope, scope_key, content, content_hash, revision, updated_at, source, source_file)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const profile of Object.values(parsed.profiles)) {
        if (!profile || typeof profile !== 'object') continue;
        const sanitizedContent = typeof profile.content === 'string'
          ? stripProtectedCloudDocsFromUserIdentity(profile.content).stripped
          : profile.content;
        if (profile.scope !== 'user' && typeof sanitizedContent === 'string' && !sanitizedContent) {
          continue;
        }
        const sanitizedHash = sanitizedContent === profile.content
          ? profile.contentHash
          : contentHash(sanitizedContent);
        insert.run(
          profile.scope,
          profile.scopeKey,
          sanitizedContent,
          sanitizedHash,
          profile.revision,
          profile.updatedAt,
          profile.source,
          profile.sourceFile ?? null,
        );
      }
      if (typeof parsed.migratedAt === 'number') {
        db.prepare(`INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES ('migrated_at', ?)`).run(String(parsed.migratedAt));
      }
      markLegacyJsonMigrated(db);
      db.exec('COMMIT');
      logger.info({ profiles: Object.keys(parsed.profiles).length }, 'Migrated session-identities.json to SQLite');
      return;
    }
    markLegacyJsonMigrated(db);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function walFileSizeBytes(dbPath: string): number {
  if (dbPath === ':memory:') return 0;
  try {
    const walPath = `${dbPath}-wal`;
    return existsSync(walPath) ? statSync(walPath).size : 0;
  } catch {
    return 0;
  }
}

function runWalCheckpoint(
  db: DatabaseSyncInstance,
  mode: 'PASSIVE' | 'TRUNCATE',
): { busy: number; log: number; checkpointed: number } {
  try {
    if (mode === 'TRUNCATE') {
      db.exec('PRAGMA busy_timeout = 0');
    }
    const row = db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined;
    return {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    };
  } catch {
    return { busy: 1, log: 0, checkpointed: 0 };
  } finally {
    if (mode === 'TRUNCATE') {
      try {
        db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
      } catch {
        // ignore if closing
      }
    }
  }
}

function scheduleWalTruncateMaintenance(dbPath: string): void {
  if (dbPath === ':memory:' || walTruncateRetryTimer) return;
  // Back off up to a low-frequency steady-state interval without ever permanently stopping while bloated WAL remains.
  const delayMs = Math.min(
    WAL_TRUNCATE_STEADY_INTERVAL_MS,
    WAL_TRUNCATE_INITIAL_DELAY_MS * Math.pow(2, walTruncateTimerAttempts),
  );
  walTruncateTimerAttempts = Math.min(10, walTruncateTimerAttempts + 1);
  walTruncateRetryTimer = setTimeout(() => {
    walTruncateRetryTimer = null;
    if (!activeDb || activeDbPath !== dbPath || pendingWalTruncatePath !== dbPath) return;
    tryBoundedWalTruncate(activeDb, dbPath, true);
  }, delayMs);
  walTruncateRetryTimer.unref?.();
}

function tryBoundedWalTruncate(db: DatabaseSyncInstance, dbPath: string, forceNow = false): void {
  if (dbPath === ':memory:') return;
  const walBytes = walFileSizeBytes(dbPath);
  if (walBytes <= WAL_SIZE_LIMIT_BYTES) {
    if (pendingWalTruncatePath === dbPath) {
      clearWalMaintenanceState();
    }
    return;
  }

  const now = Date.now();
  if (!forceNow && now - lastWalTruncateAttemptAt < WAL_TRUNCATE_RETRY_COOLDOWN_MS) {
    pendingWalTruncatePath = dbPath;
    scheduleWalTruncateMaintenance(dbPath);
    return;
  }

  lastWalTruncateAttemptAt = now;
  const result = runWalCheckpoint(db, 'TRUNCATE');
  const remainingBytes = walFileSizeBytes(dbPath);
  if (result.busy === 0 && remainingBytes <= WAL_SIZE_LIMIT_BYTES) {
    clearWalMaintenanceState();
    readStats.walCheckpoints += 1;
    return;
  }

  pendingWalTruncatePath = dbPath;
  scheduleWalTruncateMaintenance(dbPath);
}

function checkpointWal(db: DatabaseSyncInstance, dbPath: string, reason: 'startup' | 'write'): void {
  if (dbPath === ':memory:') return;
  if (reason === 'startup') {
    tryBoundedWalTruncate(db, dbPath, true);
    return;
  }
  if (walFileSizeBytes(dbPath) > WAL_SIZE_LIMIT_BYTES) {
    tryBoundedWalTruncate(db, dbPath);
    return;
  }
  const result = runWalCheckpoint(db, 'PASSIVE');
  if (result.busy === 0 && pendingWalTruncatePath === dbPath && walFileSizeBytes(dbPath) <= WAL_SIZE_LIMIT_BYTES) {
    clearWalMaintenanceState();
  }
  readStats.walCheckpoints += 1;
}

function sanitizeStoredProtectedCloudDocs(db: DatabaseSyncInstance): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const already = db.prepare(`SELECT value FROM session_identity_meta WHERE key = 'protected_clouddocs_sanitized_v2'`).get() as { value: string } | undefined;
    if (already?.value === '1') {
      db.exec('COMMIT');
      return;
    }

    const rows = db.prepare(`
      SELECT scope, scope_key, content, content_hash
      FROM session_identity_profiles
    `).all() as Array<{ scope: SessionIdentityScope; scope_key: string; content: string; content_hash: string }>;

    const update = db.prepare(`
      UPDATE session_identity_profiles
      SET content = ?, content_hash = ?
      WHERE scope = ? AND scope_key = ?
    `);
    const remove = db.prepare(`
      DELETE FROM session_identity_profiles
      WHERE scope = ? AND scope_key = ?
    `);
    for (const row of rows) {
      const stripped = stripProtectedCloudDocsFromUserIdentity(row.content).stripped;
      if (stripped !== row.content) {
        if (row.scope !== 'user' && !stripped) {
          remove.run(row.scope, row.scope_key);
        } else {
          update.run(stripped, contentHash(stripped), row.scope, row.scope_key);
        }
      }
    }
    db.prepare(`INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES ('protected_clouddocs_sanitized_v1', '1')`).run();
    db.prepare(`INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES ('protected_clouddocs_sanitized_v2', '1')`).run();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function getDb(): DatabaseSyncInstance {
  const dbPath = localSessionIdentityDbPath();
  if (activeDb && activeDbPath === dbPath) {
    if (dbPath !== ':memory:' && !existsSync(dbPath)) {
      clearWalMaintenanceState();
      try { activeDb.close(); } catch { /* ignore */ }
      activeDb = null;
    } else {
      if (pendingWalTruncatePath === dbPath) {
        tryBoundedWalTruncate(activeDb, dbPath);
      }
      return activeDb;
    }
  }

  if (activeDb) {
    clearWalMaintenanceState();
    try { activeDb.close(); } catch { /* ignore */ }
    activeDb = null;
  }

  assertNotRealImcodesPathInTests(dbPath, DB_FILE);
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  try {
    const existingTable = db.prepare(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_identity_profiles' LIMIT 1`,
    ).get();
    if (!existingTable) {
      // Enable incremental vacuum only before first table creation; existing auto_vacuum=0 DBs must not run a blocking VACUUM on startup.
      db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};
      PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};

      CREATE TABLE IF NOT EXISTS session_identity_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_identity_profiles (
        scope TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        source_file TEXT,
        PRIMARY KEY (scope, scope_key)
      );

      CREATE INDEX IF NOT EXISTS idx_session_identity_scope
        ON session_identity_profiles(scope);

      CREATE INDEX IF NOT EXISTS idx_session_identity_meta_covering
        ON session_identity_profiles(scope, scope_key, content_hash, revision, updated_at, source, source_file);
    `);

    migrateLegacyJson(db);
    sanitizeStoredProtectedCloudDocs(db);
    checkpointWal(db, dbPath, 'startup');

    activeDb = db;
    activeDbPath = dbPath;
    return db;
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
}

export async function isSessionIdentityMigrated(): Promise<boolean> {
  const db = getDb();
  const row = db.prepare(`SELECT value FROM session_identity_meta WHERE key = 'migrated_at'`).get() as { value: string } | undefined;
  return row !== undefined && Number.isFinite(Number(row.value));
}

export async function markSessionIdentityMigrated(now = Date.now()): Promise<void> {
  return enqueueMutation(async () => {
    const db = getDb();
    db.prepare(`
      INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES ('migrated_at', ?)
    `).run(String(now));
    checkpointWal(db, activeDbPath ?? localSessionIdentityDbPath(), 'write');
  });
}

export async function getSessionIdentityMeta(key: string): Promise<string | null> {
  const trimmed = key.trim();
  if (!trimmed) return null;
  const db = getDb();
  const row = db.prepare(`SELECT value FROM session_identity_meta WHERE key = ?`).get(trimmed) as { value: string } | undefined;
  return row ? row.value : null;
}

export async function setSessionIdentityMeta(key: string, value: string): Promise<void> {
  const trimmed = key.trim();
  if (!trimmed) return;
  return enqueueMutation(async () => {
    const db = getDb();
    db.prepare(`
      INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES (?, ?)
    `).run(trimmed, value);
    checkpointWal(db, activeDbPath ?? localSessionIdentityDbPath(), 'write');
  });
}

const PROJECT_CLOUD_REV_META_PREFIX = 'project_cloud_rev:';

export async function getProjectCloudRevisionWatermark(scopeKey: string): Promise<number | null> {
  const trimmed = scopeKey.trim();
  if (!trimmed) return null;
  const db = getDb();
  const row = db.prepare(`SELECT value FROM session_identity_meta WHERE key = ?`)
    .get(`${PROJECT_CLOUD_REV_META_PREFIX}${trimmed}`) as { value: string } | undefined;
  if (!row) return null;
  const parsed = Number(row.value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
}

export async function setProjectCloudRevisionWatermark(scopeKey: string, revision: number): Promise<void> {
  const trimmed = scopeKey.trim();
  if (!trimmed || !Number.isFinite(revision)) return;
  const nextRev = Math.max(0, Math.trunc(revision));
  return enqueueMutation(async () => {
    const db = getDb();
    const metaKey = `${PROJECT_CLOUD_REV_META_PREFIX}${trimmed}`;
    const currentRow = db.prepare(`SELECT value FROM session_identity_meta WHERE key = ?`).get(metaKey) as { value: string } | undefined;
    const currentVal = currentRow && Number.isFinite(Number(currentRow.value)) ? Math.trunc(Number(currentRow.value)) : -1;
    const effective = Math.max(currentVal, nextRev);
    db.prepare(`
      INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES (?, ?)
    `).run(metaKey, String(effective));
    checkpointWal(db, activeDbPath ?? localSessionIdentityDbPath(), 'write');
  });
}

function sanitizeAndHashExactIdentityContent(input: {
  rawContent: string;
  providedHash?: string;
  scope?: SessionIdentityScope;
}): {
  content: string;
  contentHash: string;
  strippedChanged: boolean;
  truncated: boolean;
} {
  const normalizedOriginal = normalizeSessionIdentityContent(input.rawContent);
  const stripped = normalizeSessionIdentityContent(stripProtectedCloudDocsFromUserIdentity(normalizedOriginal).stripped);
  const strippedChanged = stripped !== normalizedOriginal;
  if (!stripped) {
    return { content: '', contentHash: '', strippedChanged, truncated: false };
  }
  const truncatedResult = input.scope
    ? truncateSessionIdentityForSync(stripped, input.scope)
    : { content: stripped, truncated: false };
  const finalContent = truncatedResult.content;
  const effectiveHash = !strippedChanged && !truncatedResult.truncated && input.providedHash
    ? input.providedHash
    : contentHash(finalContent);
  return {
    content: finalContent,
    contentHash: effectiveHash,
    strippedChanged,
    truncated: truncatedResult.truncated,
  };
}

export async function applyCanonicalProjectCloudSync(input: {
  scopeKey: string;
  deleted: boolean;
  revision?: number;
  updatedAt?: number;
  content?: string;
  contentHash?: string;
  onlyIfAbsent?: boolean;
}): Promise<{ applied: boolean; profile?: SessionIdentityProfile }> {
  const scopeKey = input.scopeKey.trim();
  if (!scopeKey || isLocalProjectIdentityOverrideKey(scopeKey) || !isCanonicalProjectIdentityKey(scopeKey)) {
    return { applied: false };
  }
  return enqueueMutation(async () => {
    const db = getDb();
    const metaKey = `${PROJECT_CLOUD_REV_META_PREFIX}${scopeKey}`;
    db.exec('BEGIN IMMEDIATE');
    try {
      const wmRow = db.prepare(`SELECT value FROM session_identity_meta WHERE key = ?`).get(metaKey) as { value: string } | undefined;
      const watermark = wmRow && Number.isFinite(Number(wmRow.value)) && Number(wmRow.value) >= 0
        ? Math.trunc(Number(wmRow.value))
        : null;
      const existingRow = db.prepare(`
        SELECT scope, scope_key, content, content_hash, revision, updated_at, source, source_file
        FROM session_identity_profiles WHERE scope = ? AND scope_key = ?
      `).get(SESSION_IDENTITY_SCOPES.PROJECT, scopeKey) as ProfileRow | undefined;

      const rev = typeof input.revision === 'number' && Number.isFinite(input.revision)
        ? Math.max(0, Math.trunc(input.revision))
        : undefined;

      if (input.deleted) {
        if (rev !== undefined && watermark !== null && rev < watermark) {
          db.exec('ROLLBACK');
          return { applied: false };
        }
        const delRes = db.prepare(`
          DELETE FROM session_identity_profiles WHERE scope = ? AND scope_key = ?
        `).run(SESSION_IDENTITY_SCOPES.PROJECT, scopeKey);
        if (rev !== undefined) {
          const nextWm = watermark !== null ? Math.max(watermark, rev) : rev;
          db.prepare(`INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES (?, ?)`).run(metaKey, String(nextWm));
        }
        db.exec('COMMIT');
        if (Number(delRes.changes) > 0) maybeBoundedIncrementalVacuum(db);
        checkpointWal(db, activeDbPath ?? localSessionIdentityDbPath(), 'write');
        return { applied: true };
      }

      if (input.onlyIfAbsent && existingRow) {
        db.exec('ROLLBACK');
        return { applied: false };
      }
      const effectiveRev = rev ?? 1;
      if (watermark !== null && (effectiveRev < watermark || (effectiveRev === watermark && !existingRow))) {
        db.exec('ROLLBACK');
        return { applied: false };
      }
      if (typeof input.content !== 'string') {
        db.exec('ROLLBACK');
        return { applied: false };
      }
      const sanitized = sanitizeAndHashExactIdentityContent({
        rawContent: input.content,
        providedHash: typeof input.contentHash === 'string' && input.contentHash ? input.contentHash : undefined,
        scope: SESSION_IDENTITY_SCOPES.PROJECT,
      });
      if (!sanitized.content) {
        if (sanitized.strippedChanged) {
          const delRes = db.prepare(`
            DELETE FROM session_identity_profiles WHERE scope = ? AND scope_key = ?
          `).run(SESSION_IDENTITY_SCOPES.PROJECT, scopeKey);
          const nextWm = watermark !== null ? Math.max(watermark, effectiveRev) : effectiveRev;
          db.prepare(`INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES (?, ?)`).run(metaKey, String(nextWm));
          db.exec('COMMIT');
          if (Number(delRes.changes) > 0) maybeBoundedIncrementalVacuum(db);
          checkpointWal(db, activeDbPath ?? localSessionIdentityDbPath(), 'write');
          return { applied: true };
        }
        db.exec('ROLLBACK');
        return { applied: false };
      }
      if (watermark !== null && effectiveRev === watermark && existingRow?.content_hash === sanitized.contentHash) {
        db.exec('ROLLBACK');
        return { applied: false };
      }
      const updatedAt = typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) ? input.updatedAt : Date.now();
      const source: 'web' | 'mcp' = input.onlyIfAbsent ? 'mcp' : 'web';
      db.prepare(`
        INSERT OR REPLACE INTO session_identity_profiles
          (scope, scope_key, content, content_hash, revision, updated_at, source, source_file)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        SESSION_IDENTITY_SCOPES.PROJECT,
        scopeKey,
        sanitized.content,
        sanitized.contentHash,
        effectiveRev,
        updatedAt,
        source,
        null,
      );
      const nextWm = watermark !== null ? Math.max(watermark, effectiveRev) : effectiveRev;
      db.prepare(`INSERT OR REPLACE INTO session_identity_meta (key, value) VALUES (?, ?)`).run(metaKey, String(nextWm));
      db.exec('COMMIT');
      checkpointWal(db, activeDbPath ?? localSessionIdentityDbPath(), 'write');
      return {
        applied: true,
        profile: {
          scope: SESSION_IDENTITY_SCOPES.PROJECT,
          scopeKey,
          content: sanitized.content,
          contentHash: sanitized.contentHash,
          revision: effectiveRev,
          updatedAt,
          source,
        },
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  });
}

let mutationQueue: Promise<unknown> = Promise.resolve();

function enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
  const result = mutationQueue.then(fn, fn);
  mutationQueue = result.then(() => undefined, () => undefined);
  return result;
}

export interface LocalIdentityWrite {
  scope: SessionIdentityScope;
  scopeKey: string;
  content: string;
  revision?: number;
  /** Optional transactional CAS guard: `null` requires absent row, number requires matching revision. */
  expectedRevision?: number | null;
  /** Optional transactional CAS guard: `null` requires absent row, string requires matching content_hash. */
  expectedContentHash?: string | null;
  source: 'web' | 'mcp';
  sourceFile?: string;
  /** Suppress outbound server report (e.g. when executing a server-initiated LOCAL_REQUEST). */
  skipReport?: boolean;
}

export class SessionIdentityRevisionConflictError extends Error {
  constructor(message = 'identity revision conflict') {
    super(message);
    this.name = 'SessionIdentityRevisionConflictError';
  }
}

/**
 * Covering-index query for metadata-only reads:
 * projects ONLY the 7 columns stored in `idx_session_identity_meta_covering` (never `content`),
 * and orders by index leading keys `(scope, scope_key)` so SQLite uses
 * `SCAN session_identity_profiles USING COVERING INDEX idx_session_identity_meta_covering`
 * without touching table/overflow pages or running a temp B-tree sort.
 */
export const SESSION_IDENTITY_METADATA_COVERING_SELECT_SQL = `
  SELECT scope, scope_key, content_hash, revision, updated_at, source, source_file
  FROM session_identity_profiles INDEXED BY idx_session_identity_meta_covering
  ORDER BY scope ASC, scope_key ASC
`;

const PROFILE_BY_KEY_SELECT_SQL = `
  SELECT scope, scope_key, content, content_hash, revision, updated_at, source, source_file
  FROM session_identity_profiles
  WHERE scope = ? AND scope_key = ?
`;

type StatementSync = ReturnType<DatabaseSyncInstance['prepare']>;

function readProfilesByKeysWithStatement(
  stmt: StatementSync,
  keys: ReadonlyArray<SessionIdentityProfileKey>,
): SessionIdentityProfile[] {
  if (keys.length === 0) return [];
  const unique: SessionIdentityProfileKey[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const id = `${key.scope}\0${key.scopeKey}`;
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(key);
  }
  const profiles: SessionIdentityProfile[] = [];
  for (const { scope, scopeKey } of unique) {
    readStats.pkReads += 1;
    const row = stmt.get(scope, scopeKey) as unknown as ProfileRow | undefined;
    if (row) profiles.push(rowToProfile(row));
  }
  return profiles;
}

export interface LocalIdentitySnapshotReader {
  listMetadata(): SessionIdentityProfileMeta[];
  getProfilesByKeys(keys: ReadonlyArray<SessionIdentityProfileKey>): SessionIdentityProfile[];
}

/**
 * Executes metadata covering scan and targeted PK content loads inside ONE synchronous
 * SQLite WAL read transaction (zero `await` inside), guaranteeing snapshot consistency
 * across metadata selection, cache comparison, and PK content retrieval.
 */
export function withLocalSessionIdentityReadSnapshot<T>(
  fn: (reader: LocalIdentitySnapshotReader) => T,
): T {
  const db = getDb();
  const metaStmt = db.prepare(SESSION_IDENTITY_METADATA_COVERING_SELECT_SQL);
  const pkStmt = db.prepare(PROFILE_BY_KEY_SELECT_SQL);
  db.exec('BEGIN DEFERRED');
  try {
    const reader: LocalIdentitySnapshotReader = {
      listMetadata: () => {
        readStats.metaScans += 1;
        const rows = metaStmt.all() as unknown as ProfileMetaRow[];
        return rows.map(rowToProfileMeta);
      },
      getProfilesByKeys: (keys) => readProfilesByKeysWithStatement(pkStmt, keys),
    };
    const result = fn(reader);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export async function listLocalSessionIdentityProfiles(): Promise<SessionIdentityProfile[]> {
  try {
    const db = getDb();
    readStats.listScans += 1;
    const rows = db.prepare(`
      SELECT scope, scope_key, content, content_hash, revision, updated_at, source, source_file
      FROM session_identity_profiles
      ORDER BY rowid ASC
    `).all() as unknown as ProfileRow[];
    return rows.map(rowToProfile);
  } catch {
    return [];
  }
}

/**
 * Lightweight metadata-only scan via covering index (NEVER touches `content` or its overflow pages).
 * Propagates SQLite read errors (fail-closed) so callers like sync never confuse
 * a locked or unreadable store with an empty identity table.
 */
export async function listLocalSessionIdentityMetadata(): Promise<SessionIdentityProfileMeta[]> {
  const db = getDb();
  readStats.metaScans += 1;
  const rows = db.prepare(SESSION_IDENTITY_METADATA_COVERING_SELECT_SQL).all() as unknown as ProfileMetaRow[];
  return rows.map(rowToProfileMeta);
}

/**
 * Batch-read full profiles (including `content`) strictly by primary key `(scope, scope_key)`.
 * Deduplicates requested keys and propagates SQLite read errors (fail-closed).
 */
export async function getLocalSessionIdentityProfilesByKeys(
  keys: ReadonlyArray<SessionIdentityProfileKey>,
): Promise<SessionIdentityProfile[]> {
  if (keys.length === 0) return [];
  const db = getDb();
  const stmt = db.prepare(PROFILE_BY_KEY_SELECT_SQL);
  return readProfilesByKeysWithStatement(stmt, keys);
}

/**
 * Primary-key lookup that propagates SQLite read errors (fail-closed) so callers
 * performing read-modify-write (e.g. MCP `session_identity_get`/`set(append)`
 * or automatic topology sync) never treat a locked/corrupt store as empty.
 */
export async function getLocalSessionIdentityProfileStrict(
  scope: SessionIdentityScope,
  scopeKey: string,
): Promise<SessionIdentityProfile | null> {
  const db = getDb();
  readStats.pkReads += 1;
  const row = db.prepare(`
    SELECT scope, scope_key, content, content_hash, revision, updated_at, source, source_file
    FROM session_identity_profiles
    WHERE scope = ? AND scope_key = ?
  `).get(scope, scopeKey) as unknown as ProfileRow | undefined;
  return row ? rowToProfile(row) : null;
}

export async function getLocalSessionIdentityProfile(
  scope: SessionIdentityScope,
  scopeKey: string,
): Promise<SessionIdentityProfile | null> {
  try {
    return await getLocalSessionIdentityProfileStrict(scope, scopeKey);
  } catch {
    return null;
  }
}

export async function putLocalSessionIdentityProfile(input: LocalIdentityWrite): Promise<SessionIdentityProfile> {
  const diskRaw = stripProtectedCloudDocsFromUserIdentity(input.content).stripped;
  const content = normalizeSessionIdentityContent(diskRaw);
  const error = sessionIdentityContentError(content, input.scope);
  if (error) throw new Error(error);

  const profile = await enqueueMutation(async () => {
    const hash = contentHash(content);
    const now = Date.now();
    const db = getDb();
    let revision = 1;

    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = db.prepare(`
        SELECT revision, content_hash FROM session_identity_profiles WHERE scope = ? AND scope_key = ?
      `).get(input.scope, input.scopeKey) as { revision: number; content_hash: string } | undefined;
      if (input.expectedRevision !== undefined) {
        const actualRevision = previous?.revision ?? null;
        if (actualRevision !== input.expectedRevision) {
          throw new SessionIdentityRevisionConflictError(
            `identity revision conflict (${input.scope}:${input.scopeKey}: expected=${String(input.expectedRevision)}, actual=${String(actualRevision)})`,
          );
        }
      }
      if (input.expectedContentHash !== undefined) {
        const actualHash = previous?.content_hash ?? null;
        if (actualHash !== input.expectedContentHash) {
          throw new SessionIdentityRevisionConflictError(
            `identity content conflict (${input.scope}:${input.scopeKey})`,
          );
        }
      }
      revision = Math.max(previous?.revision ?? 0, input.revision ?? 0) + 1;
      db.prepare(`
        INSERT OR REPLACE INTO session_identity_profiles
          (scope, scope_key, content, content_hash, revision, updated_at, source, source_file)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.scope,
        input.scopeKey,
        content,
        hash,
        revision,
        now,
        input.source,
        input.sourceFile ?? null,
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    checkpointWal(db, activeDbPath ?? localSessionIdentityDbPath(), 'write');

    const next: DiskProfile = {
      scope: input.scope,
      scopeKey: input.scopeKey,
      content,
      contentHash: hash,
      revision,
      updatedAt: now,
      source: input.source,
      ...(input.sourceFile ? { sourceFile: input.sourceFile } : {}),
    };
    return next;
  });

  if (!input.skipReport) {
    if (profile.scope === 'user') {
      if (!isDaemonHostConfirmedShared()) {
        await dispatchReport({
          type: SESSION_IDENTITY_WS.USER_REPORT,
          content: truncateSessionIdentityForSync(profile.content, SESSION_IDENTITY_SCOPES.USER).content,
          source: profile.source, sourceFile: profile.sourceFile,
        });
      }
    } else if (profile.scope === 'project') {
      if (
        !isLocalProjectIdentityOverrideKey(profile.scopeKey)
        && isCanonicalProjectIdentityKey(profile.scopeKey)
        && !isDaemonHostConfirmedShared()
      ) {
        await dispatchReport({
          type: SESSION_IDENTITY_WS.PROJECT_REPORT,
          scopeKey: profile.scopeKey,
          content: truncateSessionIdentityForSync(profile.content, SESSION_IDENTITY_SCOPES.PROJECT).content,
          source: profile.source,
          ...(profile.sourceFile ? { sourceFile: profile.sourceFile } : {}),
        });
      }
      // Non-canonical projects (tmp / local/...), local:* overrides, and confirmed shared hosts never report or sync to server.
    } else {
      await dispatchReport({
        type: SESSION_IDENTITY_WS.LOCAL_REPORT, scope: profile.scope, scopeKey: profile.scopeKey,
        contentHash: profile.contentHash, contentLength: sessionIdentityContentLength(profile.content),
        revision: profile.revision, updatedAt: profile.updatedAt,
        source: profile.source, sourceFile: profile.sourceFile,
      });
    }
  }
  return { ...profile };
}

export async function putLocalSessionIdentityProfileExact(input: {
  scope: SessionIdentityScope;
  scopeKey: string;
  content: string;
  contentHash: string;
  revision: number;
  updatedAt: number;
  source: 'web' | 'mcp';
  sourceFile?: string;
}): Promise<SessionIdentityProfile> {
  const { content, contentHash: effectiveHash } = sanitizeAndHashExactIdentityContent({
    rawContent: input.content,
    providedHash: input.contentHash,
  });
  return enqueueMutation(async () => {
    const db = getDb();
    db.prepare(`
      INSERT OR REPLACE INTO session_identity_profiles
        (scope, scope_key, content, content_hash, revision, updated_at, source, source_file)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.scope,
      input.scopeKey,
      content,
      effectiveHash,
      input.revision,
      input.updatedAt,
      input.source,
      input.sourceFile ?? null,
    );

    checkpointWal(db, activeDbPath ?? localSessionIdentityDbPath(), 'write');

    return {
      scope: input.scope,
      scopeKey: input.scopeKey,
      content,
      contentHash: effectiveHash,
      revision: input.revision,
      updatedAt: input.updatedAt,
      source: input.source,
      ...(input.sourceFile ? { sourceFile: input.sourceFile } : {}),
    };
  });
}

function maybeBoundedIncrementalVacuum(db: DatabaseSyncInstance): void {
  try {
    const avRow = db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined;
    if (Number(avRow?.auto_vacuum ?? 0) !== 2) return;
    const flRow = db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined;
    if (Number(flRow?.freelist_count ?? 0) <= 0) return;
    db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGE_BUDGET})`);
  } catch {
    // Best-effort bounded page reclaim after deletes; never fail the mutation.
  }
}

export interface LocalIdentityDeleteExpected {
  expectedRevision?: number | null;
  expectedContentHash?: string | null;
}

let localUserIdentityDeletionSeq = 0;

/**
 * Monotonic counter bumped whenever the local `user` identity row is actually
 * deleted and committed, including local MCP clears whose server report omits
 * echoing a delete push back to this originating daemon.
 */
export function getLocalUserIdentityDeletionSeq(): number {
  return localUserIdentityDeletionSeq;
}

export async function removeLocalSessionIdentityProfileQuiet(
  scope: SessionIdentityScope,
  scopeKey: string,
  expected?: LocalIdentityDeleteExpected,
): Promise<boolean> {
  return enqueueMutation(async () => {
    const db = getDb();
    const hasExpectation = expected && (expected.expectedRevision !== undefined || expected.expectedContentHash !== undefined);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (hasExpectation) {
        const previous = db.prepare(`
          SELECT revision, content_hash FROM session_identity_profiles WHERE scope = ? AND scope_key = ?
        `).get(scope, scopeKey) as { revision: number; content_hash: string } | undefined;
        if (expected.expectedRevision !== undefined) {
          const actualRevision = previous?.revision ?? null;
          if (actualRevision !== expected.expectedRevision) {
            throw new SessionIdentityRevisionConflictError(
              `identity revision conflict (${scope}:${scopeKey}: expected=${String(expected.expectedRevision)}, actual=${String(actualRevision)})`,
            );
          }
        }
        if (expected.expectedContentHash !== undefined) {
          const actualHash = previous?.content_hash ?? null;
          if (actualHash !== expected.expectedContentHash) {
            throw new SessionIdentityRevisionConflictError(
              `identity content conflict (${scope}:${scopeKey})`,
            );
          }
        }
      }
      const result = db.prepare(`
        DELETE FROM session_identity_profiles WHERE scope = ? AND scope_key = ?
      `).run(scope, scopeKey);
      db.exec('COMMIT');
      const existed = Number(result.changes) > 0;
      if (existed) {
        if (scope === SESSION_IDENTITY_SCOPES.USER && scopeKey === '') {
          localUserIdentityDeletionSeq += 1;
        }
        maybeBoundedIncrementalVacuum(db);
        checkpointWal(db, activeDbPath ?? localSessionIdentityDbPath(), 'write');
      }
      return existed;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  });
}

export async function removeLocalSessionIdentityProfile(
  scope: SessionIdentityScope,
  scopeKey: string,
  opts?: { skipReport?: boolean } & LocalIdentityDeleteExpected,
): Promise<boolean> {
  const existed = await removeLocalSessionIdentityProfileQuiet(scope, scopeKey, {
    expectedRevision: opts?.expectedRevision,
    expectedContentHash: opts?.expectedContentHash,
  });
  if (existed && !opts?.skipReport) {
    if (scope === 'user') {
      if (!isDaemonHostConfirmedShared()) {
        await dispatchReport({ type: SESSION_IDENTITY_WS.USER_REPORT, deleted: true });
      }
    } else if (scope === 'project') {
      if (
        !isLocalProjectIdentityOverrideKey(scopeKey)
        && isCanonicalProjectIdentityKey(scopeKey)
        && !isDaemonHostConfirmedShared()
      ) {
        await dispatchReport({ type: SESSION_IDENTITY_WS.PROJECT_REPORT, scopeKey, deleted: true });
      }
    } else {
      await dispatchReport({ type: SESSION_IDENTITY_WS.LOCAL_REPORT, scope, scopeKey, deleted: true });
    }
  }
  return existed;
}

/**
 * Immediately purges all session-scoped identity profiles for the specified session name.
 * Handles both `${serverId}:${sessionName}` and `${sessionName}` scopeKey formats.
 */
export async function removeSessionIdentitiesForSession(sessionName: string): Promise<number> {
  if (!sessionName || !sessionName.trim()) return 0;
  const name = sessionName.trim();
  return enqueueMutation(async () => {
    const db = getDb();
    const result = db.prepare(`
      DELETE FROM session_identity_profiles
      WHERE scope = 'session'
        AND (scope_key = ? OR scope_key LIKE '%:' || ?)
    `).run(name, name);
    const deleted = Number(result.changes);
    if (deleted > 0) {
      maybeBoundedIncrementalVacuum(db);
      checkpointWal(db, activeDbPath ?? localSessionIdentityDbPath(), 'write');
      logger.info({ sessionName: name, deleted }, 'Removed session-scoped identity profiles');
    }
    return deleted;
  });
}

/**
 * Drops session-scoped profiles whose sessionName is not among the active sessions.
 * User, project and pair profiles are preserved.
 */
export async function pruneOrphanedSessionIdentityProfiles(
  activeSessionNames: ReadonlySet<string>,
): Promise<number> {
  return enqueueMutation(async () => {
    const db = getDb();
    const rows = db.prepare(`
      SELECT scope_key FROM session_identity_profiles WHERE scope = 'session'
    `).all() as Array<{ scope_key: string }>;

    const toDelete: string[] = [];
    for (const row of rows) {
      const parts = row.scope_key.split(':');
      const sessionName = parts.length > 1 ? parts.slice(1).join(':') : parts[0];
      if (!activeSessionNames.has(sessionName)) {
        toDelete.push(row.scope_key);
      }
    }

    if (toDelete.length === 0) return 0;

    const del = db.prepare(`DELETE FROM session_identity_profiles WHERE scope = 'session' AND scope_key = ?`);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const scopeKey of toDelete) {
        del.run(scopeKey);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    maybeBoundedIncrementalVacuum(db);
    checkpointWal(db, activeDbPath ?? localSessionIdentityDbPath(), 'write');
    return toDelete.length;
  });
}

export function identityStoreReadStatsForTests(): {
  loads: number;
  cacheHits: number;
  sharedLoads: number;
  pkReads: number;
  listScans: number;
  metaScans: number;
  walCheckpoints: number;
} {
  return {
    loads: readStats.loads,
    cacheHits: readStats.cacheHits,
    sharedLoads: readStats.sharedLoads,
    pkReads: readStats.pkReads,
    listScans: readStats.listScans,
    metaScans: readStats.metaScans,
    walCheckpoints: readStats.walCheckpoints,
  };
}

export function resetIdentityStoreCacheForTests(): void {
  clearWalMaintenanceState();
  lastWalTruncateAttemptAt = 0;
  if (activeDb) {
    try { activeDb.close(); } catch { /* ignore */ }
    activeDb = null;
  }
  activeDbPath = null;
  readStats.loads = 0;
  readStats.cacheHits = 0;
  readStats.sharedLoads = 0;
  readStats.pkReads = 0;
  readStats.listScans = 0;
  readStats.metaScans = 0;
  readStats.walCheckpoints = 0;
}
