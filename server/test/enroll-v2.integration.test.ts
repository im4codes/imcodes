import { CONTROLLED_NODE_ABI_EDGE, CONTROLLED_NODE_ABI_GLIBC217, CONTROLLED_NODE_ABI_MODERN, CONTROLLED_NODE_ABI_PROFILE_FIELD, CONTROLLED_NODE_ABI_PROFILES, normalizeControlledNodeAbiProfile } from '../../shared/controlled-node-abi.js';
/**
 * Controlled-node v2 enrollment + download ticket — real PostgreSQL
 * (testcontainers via integration-global). Covers the integrated repair:
 *   - separate controlled_node_enrollments_v2 table (audit E1)
 *   - v2 redeem with {version:2, installId, nodeTokenHash, os, arch} body
 *   - permanent multi-use package identity with per-machine install rows
 *   - idempotent replay (same install identity → same server)
 *   - mismatch (same installId with another hash, or reused hash) → 409
 *   - ticket mint only from a build-pipeline sidecar whose digest matches
 *   - bearer download with same encrypted_code reused across retries
 *   - Range check before incrementing consume_count
 *   - HTTPS origin enforcement in production
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { runBootstrapPage } from './helpers/controlled-node-bootstrap.js';
import { randomBytes, createHash, createCipheriv } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, readFile, writeFile, mkdir, rm, readdir, rename, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { splitSqlStatements } from '../src/db/sql-lexer.js';
import { createUser as createUserRow, createServer, setControlledNodeTargetGroupRedeemReady } from '../src/db/queries.js';
import { signJwt, encryptBotConfig, decryptBotConfig } from '../src/security/crypto.js';
import { redeemEnrollmentV2 } from '../../src/node/enrollment.js';
import { createEnrollRoutes, runEnrollmentRetention } from '../src/routes/enroll.js';
import { adminRoutes } from '../src/routes/admin.js';
import { runMigrateCli } from '../src/db/migrate-cli.js';
import {
  createArtifactCatalog,
  makeSafeCloseOnce,
  type ArtifactCatalog,
} from '../src/services/controlled-node-artifact-catalog.js';
import {
  invalidateR2ReleaseManifestCache,
  resolveArtifactChannel,
  setR2ManifestFetchForTests,
} from '../src/services/controlled-node-artifact-distribution.js';
import { NODE_ROLE, decodeEnrollmentTrailer, decodeEnrollmentTrailerWithRange } from '../../shared/remote-exec.js';
import {
  CONTROLLED_NODE_ID_MIN,
  isControlledNodeId,
} from '../../shared/controlled-node-identity.js';
import {
  generateControlledNodeId,
  insertControlledServerWithNodeId,
  type SecureRandomBytes,
} from '../src/services/controlled-node-identity.js';
import { inspectWindowsAuthenticodeEnrollmentContainer } from '../../shared/windows-authenticode-enrollment.js';
import {
  ACCEPT_ENCODING_HEADER,
  CONTENT_ENCODING_HEADER,
  EXPECTED_USER_ID_HEADER,
} from '../../shared/http-header-names.js';
import { AUTH_IDENTITY_ERRORS } from '../../shared/auth-identity.js';
import { appleDesignatedRequirement } from '../../shared/macos-code-requirement.js';
import {
  CONTROLLED_NODE_ARTIFACT_COMPRESSION_ENCODING,
  CONTROLLED_NODE_ARTIFACT_ASSETS,
  CONTROLLED_NODE_ARTIFACT_HEADERS,
  CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
  CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME,
  CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
  CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_PENDING,
  CONTROLLED_NODE_TICKET_DELIVERY,
  CONTROLLED_NODE_TICKET_MAX_CONSUMES,
  CONTROLLED_NODE_TICKET_TTL_MS,
  isControlledNodeInstallCode,
  type ControlledNodeTicketDelivery,
} from '../../shared/controlled-node-artifacts.js';
import { controlledNodeInstallCommandRoutes } from '../src/routes/controlled-node-install.js';
import {
  CONTROLLED_NODE_INSTALL_EXECUTABLE_PATH,
  CONTROLLED_NODE_INSTALL_PAYLOAD_PATH,
  validateEnrollmentPayload,
  type ControlledNodeInstallPayloadResponse,
} from '../../shared/controlled-node-install.js';
import {
  REMOTE_DESKTOP_LEGACY_UPGRADE_PROTOCOL_VERSION,
  REMOTE_DESKTOP_MACOS_COMPONENT_ORDER,
  REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME,
  REMOTE_DESKTOP_MACOS_LAUNCH_AGENT_FILENAME,
  REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME,
  REMOTE_DESKTOP_MACOS_TEAM_ID,
  REMOTE_DESKTOP_MACOS_VIRTUAL_DISPLAY_HELPER_FILENAME,
  REMOTE_DESKTOP_MACOS_WORKER_ARTIFACT_KIND,
  REMOTE_DESKTOP_MACOS_WORKER_FILENAME,
  REMOTE_DESKTOP_MACOS_WORKER_MANIFEST_VERSION,
  decodeRemoteDesktopMacosComponentSetPrefix,
  REMOTE_DESKTOP_MACOS_COMPONENT_SET_PREFIX_BYTES,
  remoteDesktopMacosComponentSetFilename,
  REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
  REMOTE_DESKTOP_LINUX_WORKER_PLATFORM_DIR,
  REMOTE_DESKTOP_WORKER_FILENAME,
  REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX,
} from '../../shared/remote-desktop-worker.js';
import { WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN } from '../../shared/remote-desktop-qualification.js';

let db: Database;
let initialTargetGroupReadyOnMigration: boolean | null = null;
const hex = (n: number) => randomBytes(n).toString('hex');
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

let exeDir: string;
let artifactCatalog: ArtifactCatalog;
const prevWindowsTransitionMinVersion = process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION;
const FAKE_BINARY = Buffer.from('IMCODES_FAKE_EXECUTABLE_BINARY_v1');
const COMPRESSIBLE_FAKE_BINARY = Buffer.alloc(4096, 0x41);
function fakeSignedWindowsPe(): Buffer {
  const certificateOffset = 512;
  const certificateSize = 16;
  const file = Buffer.alloc(certificateOffset + certificateSize, 0x5a);
  file.writeUInt32LE(0x80, 0x3c);
  file.writeUInt32LE(0x00004550, 0x80);
  const optional = 0x80 + 24;
  file.writeUInt16LE(0x20b, optional);
  file.writeUInt32LE(16, optional + 108);
  const securityEntry = optional + 112 + 4 * 8;
  file.writeUInt32LE(certificateOffset, securityEntry);
  file.writeUInt32LE(certificateSize, securityEntry + 4);
  file.writeUInt32LE(certificateSize, certificateOffset);
  file.writeUInt16LE(0x0200, certificateOffset + 4);
  file.writeUInt16LE(0x0002, certificateOffset + 6);
  return file;
}
const FAKE_WINDOWS_SIGNED_PE = fakeSignedWindowsPe();
const TEST_ENCRYPTION_KEY = 'test-bot-encryption-key-do-not-use-in-prod';

async function writeManifest(
  fileName: 'imcodes-node-linux' | 'imcodes-node.exe' | 'imcodes-node-macos',
  os: 'linux' | 'win32' | 'darwin',
  arch: 'x64' | 'arm64' | 'universal',
  bytes: Buffer = FAKE_BINARY,
): Promise<void> {
  await writeFile(join(exeDir, `${fileName}.manifest.json`), JSON.stringify({
    schemaVersion: 1,
    artifact: {
      fileName,
      os,
      arch,
      size: bytes.length,
      sha256: sha256(bytes),
      ...(os === 'win32' ? { authenticodeSignerSha256: 'c'.repeat(64) } : {}),
    },
    toolchain: {
      nodeVersion: 'v22.11.0',
      nodeArchive: `node-v22.11.0-${os}-${arch}.tar.gz`,
      nodeArchiveSha256: 'a'.repeat(64),
      postjectVersion: '1.0.0-alpha.6',
    },
    build: { commit: 'a'.repeat(40), version: '2026.7.1234-dev.5' },
  }));
}

async function writeRemoteDesktopRelease(workerVersion: string): Promise<{
  workerBytes: Buffer;
  virtualDisplayBytes: Buffer;
  workerManifest: Record<string, unknown>;
  workerManifestBytes: Buffer;
}> {
  const workerBytes = Buffer.from('FAKE_PINNED_LIBWEBRTC_WORKER');
  const virtualDisplayBytes = Buffer.from('SIGNED_VIRTUAL_DISPLAY_ARCHIVE');
  const workerDir = join(exeDir, 'remote-desktop-worker', 'win32-x64');
  await mkdir(workerDir, { recursive: true });
  const workerManifest = {
    manifestVersion: 2,
    workerVersion,
    protocolVersion: 2,
    ipcVersion: 1,
    os: 'win32',
    arch: 'x64',
    fileName: REMOTE_DESKTOP_WORKER_FILENAME,
    size: workerBytes.length,
    sha256: sha256(workerBytes),
    authenticodeSignerSha256: 'c'.repeat(64),
    libwebrtcRevision: WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.mediaStackDecision.libwebrtcRevision,
    virtualDisplay: {
      archiveFileName: 'imcodes-virtual-display.zip',
      packageManifestFileName: 'imcodes-virtual-display.manifest.json',
      size: virtualDisplayBytes.length,
      sha256: sha256(virtualDisplayBytes),
    },
    toolchain: {
      msvc: '14.44',
      windowsSdk: '10.0.26100.0',
      cmake: 'not-used-gn',
      ninja: '1.13.1',
      depotTools: WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.mediaStackDecision.depotToolsRevision,
    },
  };
  const workerManifestBytes = Buffer.from(JSON.stringify(workerManifest));
  await Promise.all([
    writeFile(join(workerDir, REMOTE_DESKTOP_WORKER_FILENAME), workerBytes),
    writeFile(
      join(workerDir, `${REMOTE_DESKTOP_WORKER_FILENAME}${REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}`),
      workerManifestBytes,
    ),
    writeFile(join(workerDir, 'imcodes-virtual-display.zip'), virtualDisplayBytes),
  ]);
  return { workerBytes, virtualDisplayBytes, workerManifest, workerManifestBytes };
}

type MacosComponentKind = typeof REMOTE_DESKTOP_MACOS_COMPONENT_ORDER[number];

async function writeMacosRemoteDesktopRelease(
  arch: 'arm64' | 'x64',
  workerVersion = '2026.7.1234-dev.5',
): Promise<{ manifestBytes: Buffer; components: Record<MacosComponentKind, Buffer> }> {
  const directory = join(exeDir, 'remote-desktop-worker', `darwin-${arch}`);
  await mkdir(directory, { recursive: true });
  // EVERY map below is typed against the shared canonical order, so omitting a
  // component is a COMPILE error rather than a `join(directory, undefined)` at
  // runtime. That is exactly how this fixture drifted to three components while
  // the shared runtime already required four.
  const components: Record<MacosComponentKind, Buffer> = {
    worker: Buffer.from(`signed-${arch}-worker`),
    launchAgent: Buffer.from(`signed-${arch}-launch-agent`),
    disclosure: Buffer.from(`signed-${arch}-disclosure`),
    virtualDisplayHelper: Buffer.from(`signed-${arch}-virtual-display-helper`),
  };
  const fileNames: Record<MacosComponentKind, string> = {
    worker: REMOTE_DESKTOP_MACOS_WORKER_FILENAME,
    launchAgent: REMOTE_DESKTOP_MACOS_LAUNCH_AGENT_FILENAME,
    disclosure: REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME,
    virtualDisplayHelper: REMOTE_DESKTOP_MACOS_VIRTUAL_DISPLAY_HELPER_FILENAME,
  };
  // Use the same pinned release identity as the production validator. A
  // shape-valid foreign Team ID is intentionally rejected by that boundary.
  const teamId = REMOTE_DESKTOP_MACOS_TEAM_ID;
  const bundleIdentifiers: Record<MacosComponentKind, string> = {
    worker: 'cc.imcodes.node.remote-desktop-worker',
    launchAgent: 'cc.imcodes.node.remote-desktop-agent',
    disclosure: 'cc.imcodes.node.remote-desktop-disclosure',
    virtualDisplayHelper: 'cc.imcodes.node.remote-desktop-virtual-display-helper',
  };
  const notarizationSeeds: Record<MacosComponentKind, string> = {
    worker: 'a', launchAgent: 'b', disclosure: 'c', virtualDisplayHelper: 'd',
  };
  const component = (kind: MacosComponentKind, seed: string) => ({
    fileName: fileNames[kind],
    size: components[kind].length,
    sha256: sha256(components[kind]),
    notarization: {
      status: 'accepted',
      submissionId: '123e4567-e89b-42d3-a456-426614174000',
      ticketSha256: seed.repeat(64),
      stapled: true,
      stapleValidated: true,
    },
  });
  const manifest = {
    manifestVersion: REMOTE_DESKTOP_MACOS_WORKER_MANIFEST_VERSION,
    artifactKind: REMOTE_DESKTOP_MACOS_WORKER_ARTIFACT_KIND,
    workerVersion,
    protocolVersion: 2,
    ipcVersion: 1,
    os: 'darwin',
    arch,
    // Built FROM the shared canonical order. A second hand-written list here is
    // what allowed the three/four split in the first place.
    components: Object.fromEntries(REMOTE_DESKTOP_MACOS_COMPONENT_ORDER.map(
      (kind) => [kind, component(kind, notarizationSeeds[kind])],
    )) as Record<MacosComponentKind, ReturnType<typeof component>>,
    libwebrtcRevision: WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.mediaStackDecision.libwebrtcRevision,
    minimumOsVersion: '13.0',
    codeSignature: {
      teamId,
      bundles: Object.fromEntries(REMOTE_DESKTOP_MACOS_COMPONENT_ORDER.map((kind) => [kind, {
        bundleIdentifier: bundleIdentifiers[kind],
        // Built, not spelled. This fixture hand-wrote the requirement and got
        // two things wrong at once: it quoted a team ID that codesign leaves
        // bare, and it omitted the two Developer ID marker OIDs entirely -- so
        // it described a signature no component could ever carry, and the
        // manifest was refused with a 503 that named nothing.
        designatedRequirement: appleDesignatedRequirement(bundleIdentifiers[kind], teamId),
        hardenedRuntime: true,
      }])),
    },
    toolchain: { xcode: '16.4', macosSdk: '15.5', clang: '17.0.0' },
  };
  // LOAD-BEARING anti-drift guard. The two failures this fixture caused were
  // `join(directory, undefined)` -- a fixture that silently wrote three files
  // while the shared runtime demanded four. Assert the produced manifest and
  // the files about to be written both cover the canonical set EXACTLY, so a
  // future component addition fails here with a readable message instead of an
  // undefined path deep inside writeFile.
  expect(Object.keys(manifest.components).sort())
    .toEqual([...REMOTE_DESKTOP_MACOS_COMPONENT_ORDER].sort());
  expect(Object.keys(fileNames).sort())
    .toEqual([...REMOTE_DESKTOP_MACOS_COMPONENT_ORDER].sort());
  expect(new Set(Object.values(fileNames)).size)
    .toBe(REMOTE_DESKTOP_MACOS_COMPONENT_ORDER.length);
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  await Promise.all([
    writeFile(join(directory, REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME), manifestBytes),
    ...REMOTE_DESKTOP_MACOS_COMPONENT_ORDER.map((kind) => (
      writeFile(join(directory, fileNames[kind]), components[kind])
    )),
  ]);
  return { manifestBytes, components };
}

beforeAll(async () => {
  process.env.NODE_ENV = 'development'; // default for HTTPS-off tests; per-test overrides
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
  const rolloutRow = await db.queryOne<{ target_group_redeem_ready: boolean }>(
    'SELECT target_group_redeem_ready FROM controlled_node_rollout_state WHERE id = 1',
  );
  initialTargetGroupReadyOnMigration = rolloutRow?.target_group_redeem_ready ?? null;
  exeDir = await mkdtemp(join(tmpdir(), 'imcodes-v2-exe-'));
  await writeFile(join(exeDir, 'imcodes-node-linux'), FAKE_BINARY);
  await writeFile(join(exeDir, 'imcodes-node.exe'), FAKE_WINDOWS_SIGNED_PE);
  await mkdir(join(exeDir, 'imcodes-node-macos')); // directory, not file
  process.env.IMCODES_NODE_EXE_DIR = exeDir;
  process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = 'off';
});
afterAll(async () => {
  await rm(exeDir, { recursive: true, force: true });
  delete process.env.IMCODES_NODE_EXE_DIR;
  if (prevWindowsTransitionMinVersion === undefined) delete process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION;
  else process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = prevWindowsTransitionMinVersion;
  await db.close();
});

beforeEach(async () => {
  process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = 'off';
  artifactCatalog = createArtifactCatalog();
  await db.execute("DELETE FROM controlled_node_enrollments_v2");
  await db.execute("DELETE FROM controlled_node_artifact_manifests");
  await db.execute("DELETE FROM controlled_node_artifact_variants");
  await db.execute("DELETE FROM cron_jobs WHERE server_id IN (SELECT id FROM servers WHERE node_role = 'controlled')");
  await db.execute("DELETE FROM channel_bindings WHERE server_id IN (SELECT id FROM servers WHERE node_role = 'controlled')");
  await db.execute("DELETE FROM sessions WHERE server_id IN (SELECT id FROM servers WHERE node_role = 'controlled')");
  await db.execute("DELETE FROM servers WHERE node_role = 'controlled'");
  // Remove sidecars left by a previous test, then restore the verified
  // baseline set. Missing sidecars are intentionally fail-closed.
  const entries = await readdir(exeDir).catch(() => []);
  for (const e of entries) {
    if (e.endsWith('.manifest.json')) {
      await rm(join(exeDir, e), { force: true });
    } else if (e === 'computer-use-helper' || e === 'remote-desktop-worker' || e === 'aidesk-local-ui') {
      await rm(join(exeDir, e), { recursive: true, force: true });
    }
  }
  await writeFile(join(exeDir, 'imcodes-node-linux'), FAKE_BINARY);
  await writeManifest('imcodes-node-linux', 'linux', 'x64');
  await writeFile(join(exeDir, 'imcodes-node.exe'), FAKE_WINDOWS_SIGNED_PE);
  await writeManifest('imcodes-node.exe', 'win32', 'x64', FAKE_WINDOWS_SIGNED_PE);
  await rm(join(exeDir, 'imcodes-node-macos'), { recursive: true, force: true });
  await mkdir(join(exeDir, 'imcodes-node-macos'));
  // Restore dev mode by default (overridden per-test when needed).
  process.env.NODE_ENV = 'development';
  await setControlledNodeTargetGroupRedeemReady(db, true);
});

function buildApp(options: {
  dbOverride?: Database;
  serverUrl?: string | null;
  allowedOrigins?: string;
  resolvedHost?: string;
  artifactCatalog?: ArtifactCatalog;
  controlledNodeIdRandomBytes?: SecureRandomBytes;
  controlledNodeTargetGroupEnabled?: string;
} = {}) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const serverUrl = options.serverUrl === undefined ? 'http://localhost' : options.serverUrl;
    (c as unknown as { env: Record<string, unknown> }).env = {
      DB: options.dbOverride ?? db,
      BOT_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      JWT_SIGNING_KEY: 'unused',
      ...(serverUrl === null ? {} : { SERVER_URL: serverUrl }),
      ALLOWED_ORIGINS: options.allowedOrigins,
      ...(options.controlledNodeTargetGroupEnabled !== undefined
        ? { CONTROLLED_NODE_TARGET_GROUP_ENABLED: options.controlledNodeTargetGroupEnabled }
        : {}),
      DATABASE_URL: 'unused',
      NODE_ENV: process.env.NODE_ENV,
    };
    if (options.resolvedHost !== undefined) c.set('resolvedHost' as never, options.resolvedHost);
    await next();
  });
  app.route('/api/enroll', createEnrollRoutes(options.artifactCatalog ?? artifactCatalog, {
    controlledNodeIdRandomBytes: options.controlledNodeIdRandomBytes,
  }));
  app.route('/api/admin', adminRoutes);
  return app;
}

async function owner(userId: string): Promise<{ serverId: string; token: string; accountToken: string }> {
  const token = hex(16);
  const serverId = hex(8);
  await createServer(db, serverId, userId, 'full-box', sha256(token));
  return { serverId, token, accountToken: signJwt({ sub: userId, role: 'owner' }, 'unused', 3600) };
}

/**
 * Desk scope: a controlled node is now created with an explicit, membership-
 * checked Desk or not at all, so every enroll test user owns one. The id is
 * derived from the user id so a ticket body can name it without threading extra
 * state through ~60 call sites.
 */
function deskOf(userId: string): string {
  return `desk-${userId}`;
}

async function createUser(dbArg: Database, userId: string) {
  const created = await createUserRow(dbArg, userId);
  await dbArg.execute(
    `INSERT INTO teams (id, name, owner_id, plan, created_at)
     VALUES ($1, $2, $3, 'free', $4) ON CONFLICT DO NOTHING`,
    [deskOf(userId), 'AI Desk', userId, Date.now()],
  );
  await dbArg.execute(
    `INSERT INTO team_members (team_id, user_id, role, joined_at)
     VALUES ($1, $2, 'owner', $3) ON CONFLICT DO NOTHING`,
    [deskOf(userId), userId, Date.now()],
  );
  return created;
}

// Installer management is an account operation, never a daemon-token grant.
function ticketHeaders(userId: string, auth: { accountToken: string }): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${auth.accountToken}`,
    [EXPECTED_USER_ID_HEADER]: userId,
  };
}

// ─────────────────────────── POST /v2/ticket ───────────────────────────

describe('POST /api/enroll/v2/ticket (artifact manifest → enrollments_v2 row)', () => {
  it('requires the caller identity expectation before creating a durable installer', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    const missing = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${o.accountToken}` },
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(missing.status).toBe(428);
    expect(await missing.json()).toEqual({ error: AUTH_IDENTITY_ERRORS.EXPECTATION_REQUIRED });

    const changed = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${o.accountToken}`,
        [EXPECTED_USER_ID_HEADER]: 'different-user',
      },
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual({ error: AUTH_IDENTITY_ERRORS.CHANGED });

    const count = await db.queryOne<{ n: string }>('SELECT COUNT(*)::text AS n FROM controlled_node_enrollments_v2');
    expect(count?.n).toBe('0');
  });

  it('returns one stable no-expiry link for concurrent copies of the same owner binding', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    const copies = await Promise.all(Array.from({ length: 8 }, async () => {
      const response = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
          version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        }),
      });
      expect(response.status).toBe(200);
      return response.json() as Promise<{
        ticketId: string; ticket: string; expiresAt: null;
        delivery: string; maxConsumes: number | null;
      }>;
    }));
    expect(new Set(copies.map(({ ticketId }) => ticketId)).size).toBe(1);
    expect(new Set(copies.map(({ ticket }) => ticket)).size).toBe(1);
    expect(copies.every(({ expiresAt }) => expiresAt === null)).toBe(true);
    expect(copies.every(({ delivery }) => delivery === CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK)).toBe(true);
    expect(copies.every(({ maxConsumes }) => maxConsumes === null)).toBe(true);

    const row = await db.queryOne<{
      ticket_expires_at: string | null; max_consumes: number | null;
      encrypted_ticket: string | null; delivery: string; matching_rows: string;
    }>(
      `SELECT ticket_expires_at, max_consumes, COALESCE(encrypted_ticket, encrypted_group_ticket) AS encrypted_ticket, delivery,
              (SELECT COUNT(*)::text FROM controlled_node_enrollments_v2
                WHERE owner_user_id = $2 AND os = 'linux' AND arch = 'x64'
                  AND delivery = 'remote_link' AND revoked_at IS NULL) AS matching_rows
         FROM controlled_node_enrollments_v2 WHERE id = $1`,
      [copies[0]!.ticketId, userId],
    );
    expect(row?.ticket_expires_at).toBeNull();
    expect(row?.max_consumes).toBeNull();
    expect(row?.encrypted_ticket).toEqual(expect.any(String));
    expect(row?.delivery).toBe(CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK);
    expect(row?.matching_rows).toBe('1');

    let mintAudits: Array<{ action: string; details: unknown }> = [];
    await vi.waitFor(async () => {
      mintAudits = await db.query<{ action: string; details: unknown }>(
        `SELECT action, details FROM audit_log
          WHERE user_id = $1 AND action = 'enroll.v2.ticket.mint'`,
        [userId],
      );
      expect(mintAudits.length).toBeGreaterThan(0);
    });
    const serializedAudit = JSON.stringify(mintAudits);
    expect(serializedAudit).not.toContain(copies[0]!.ticket);
    expect(serializedAudit).not.toContain(row!.encrypted_ticket!);
  });

  it('keys stable links by the exact owner, canonical platform, and optional host binding', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const authHost = await owner(userId);
    const otherHost = await owner(userId);
    const mint = async (hostServerId?: string) => {
      const response = await app.request('/api/enroll/v2/ticket', {
        method: 'POST', headers: ticketHeaders(userId, authHost),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
          version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
          ...(hostServerId ? { hostServerId } : {}),
        }),
      });
      expect(response.status).toBe(200);
      return response.json() as Promise<{ ticketId: string; ticket: string }>;
    };

    const unbound = await mint();
    expect(await mint()).toEqual(unbound);
    const boundToAuthHost = await mint(authHost.serverId);
    expect(await mint(authHost.serverId)).toEqual(boundToAuthHost);
    const boundToOtherHost = await mint(otherHost.serverId);
    expect(await mint(otherHost.serverId)).toEqual(boundToOtherHost);
    expect(new Set([
      unbound.ticketId, boundToAuthHost.ticketId, boundToOtherHost.ticketId,
    ])).toHaveLength(3);
    expect(new Set([
      unbound.ticket, boundToAuthHost.ticket, boundToOtherHost.ticket,
    ])).toHaveLength(3);
  });

  it('streams the currently verified artifact through an existing stable link after an upgrade', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const minted = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(minted.status).toBe(200);
    const { ticket } = await minted.json() as { ticket: string };

    const upgraded = Buffer.from('IMCODES_FAKE_EXECUTABLE_BINARY_v2');
    await writeFile(join(exeDir, 'imcodes-node-linux'), upgraded);
    await writeManifest('imcodes-node-linux', 'linux', 'x64', upgraded);
    artifactCatalog.invalidate(exeDir, 'linux', 'x64');

    const response = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(response.status).toBe(200);
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.subarray(0, upgraded.length)).toEqual(upgraded);
  });

  it('migration upgrades only active reusable rows with the exact historical remote-link shape', async () => {
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const createdAt = Date.now();
    const insertFixture = async (input: {
      ttlMs: number;
      reusable: boolean;
      installCodeHash?: string;
      revokedAt?: number;
    }): Promise<string> => {
      const row = await db.queryOne<{ id: string }>(
        `INSERT INTO controlled_node_enrollments_v2
           (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
            encrypted_code, consumed_count, max_consumes, ticket_expires_at,
            expires_at, reusable, created_at, install_code_hash, revoked_at)
         VALUES ($1, $2, $3, 'linux', 'x64', $4, 'enc', 0, 3, $5, NULL, $6, $7, $8, $9)
         RETURNING id`,
        [
          sha256(hex(16)), sha256(hex(16)), userId, sha256(hex(32)),
          createdAt + input.ttlMs, input.reusable, createdAt,
          input.installCodeHash ?? null, input.revokedAt ?? null,
        ],
      );
      return row!.id;
    };

    const historicalRemoteTtl = 24 * 60 * 60 * 1000;
    const remote = await insertFixture({
      ttlMs: historicalRemoteTtl,
      reusable: true,
    });
    const browser = await insertFixture({
      ttlMs: CONTROLLED_NODE_TICKET_TTL_MS[CONTROLLED_NODE_TICKET_DELIVERY.BROWSER],
      reusable: true,
    });
    const installCommand = await insertFixture({
      // Even an accidentally remote-sized interval cannot override the
      // install-code discriminator.
      ttlMs: historicalRemoteTtl,
      reusable: true,
      installCodeHash: sha256(hex(16)),
    });
    const legacy = await insertFixture({
      ttlMs: historicalRemoteTtl,
      reusable: false,
    });
    const revoked = await insertFixture({
      ttlMs: historicalRemoteTtl,
      reusable: true,
      revokedAt: createdAt,
    });

    const migration = await readFile(
      new URL('../src/db/migrations/087_controlled_node_remote_link_unlimited.sql', import.meta.url),
      'utf8',
    );
    await db.exec(migration);
    const rows = await db.query<{ id: string; max_consumes: number | null }>(
      `SELECT id, max_consumes
         FROM controlled_node_enrollments_v2
        WHERE id = ANY($1::uuid[])`,
      [[remote, browser, installCommand, legacy, revoked]],
    );
    const budgets = new Map(rows.map((row) => [row.id, row.max_consumes]));
    expect(budgets.get(remote)).toBeNull();
    expect(budgets.get(browser)).toBe(3);
    expect(budgets.get(installCommand)).toBe(3);
    expect(budgets.get(legacy)).toBe(3);
    expect(budgets.get(revoked)).toBe(3);
  });

  it('lets one live remote link concurrently download and enroll more than ten independent machines', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const minted = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(minted.status).toBe(200);
    const { ticket, ticketId } = await minted.json() as { ticket: string; ticketId: string };
    const enrollment = await db.queryOne<{ encrypted_code: string; max_consumes: number | null }>(
      'SELECT encrypted_code, max_consumes FROM controlled_node_enrollments_v2 WHERE id = $1',
      [ticketId],
    );
    expect(enrollment?.max_consumes).toBeNull();
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const enrollCode = decryptBotConfig(enrollment!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode;

    const machineCount = 12;
    const downloads = await Promise.all(Array.from({ length: machineCount }, async () => {
      const response = await app.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${ticket}` },
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      return { status: response.status, trailer: decodeEnrollmentTrailer(bytes) };
    }));
    expect(downloads.every(({ status }) => status === 200)).toBe(true);
    expect(downloads.every(({ trailer }) => trailer?.serverUrl === 'http://localhost')).toBe(true);

    const redemptions = await Promise.all(Array.from({ length: machineCount }, async (_, index) => {
      const nodeTokenHash = sha256(`remote-link-node-${index}-${hex(8)}`);
      const response = await app.request('/api/enroll/v2/redeem', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 2,
          enrollToken: enrollCode,
          installId: `remote-link-install-${index}`,
          nodeTokenHash,
          hostname: `remote-link-host-${index}`,
          os: 'linux',
          arch: 'x64',
        }),
      });
      return { response, nodeTokenHash };
    }));
    expect(redemptions.every(({ response }) => response.status === 200)).toBe(true);
    const identities = await Promise.all(redemptions.map(async ({ response }) => (
      await response.json() as { serverId: string; nodeId: string }
    )));
    expect(new Set(identities.map(({ serverId }) => serverId)).size).toBe(machineCount);
    expect(new Set(identities.map(({ nodeId }) => nodeId)).size).toBe(machineCount);

    const row = await db.queryOne<{ consumed_count: number; consumed_at: number | null; installs: string }>(
      `SELECT enrollment.consumed_count, enrollment.consumed_at,
              COUNT(install.id)::text AS installs
         FROM controlled_node_enrollments_v2 AS enrollment
         LEFT JOIN controlled_node_enrollment_installs AS install
           ON install.enrollment_id = enrollment.id
        WHERE enrollment.id = $1
        GROUP BY enrollment.consumed_count, enrollment.consumed_at`,
      [ticketId],
    );
    expect(row).toEqual({ consumed_count: machineCount, consumed_at: null, installs: String(machineCount) });
  });

  it('keeps a remote link until owner revocation, then mints a different replacement', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mintRemote = async (): Promise<{ ticket: string; ticketId: string }> => {
      const response = await app.request('/api/enroll/v2/ticket', {
        method: 'POST', headers: ticketHeaders(userId, o),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
          version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        }),
      });
      expect(response.status).toBe(200);
      return response.json() as Promise<{ ticket: string; ticketId: string }>;
    };

    const original = await mintRemote();
    expect(await mintRemote()).toEqual(original);
    const originalDownload = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${original.ticket}` },
    });
    expect(originalDownload.status).toBe(200);
    await originalDownload.arrayBuffer();

    const otherUserId = `u_${hex(4)}`;
    await createUser(db, otherUserId);
    const otherOwner = await owner(otherUserId);
    const foreignRevoke = await app.request('/api/enroll/v2/ticket', {
      method: 'DELETE', headers: ticketHeaders(otherUserId, otherOwner),
      body: JSON.stringify({
        version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(foreignRevoke.status).toBe(200);
    expect(await foreignRevoke.json()).toEqual({ revoked: false });
    const stillLive = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${original.ticket}` },
    });
    expect(stillLive.status).toBe(200);
    await stillLive.arrayBuffer();

    const revoke = await app.request('/api/enroll/v2/ticket', {
      method: 'DELETE', headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(revoke.status).toBe(200);
    expect(await revoke.json()).toEqual({ revoked: true });
    const revoked = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${original.ticket}` },
    });
    expect(revoked.status).toBe(401);

    const replacement = await mintRemote();
    expect(replacement.ticketId).not.toBe(original.ticketId);
    expect(replacement.ticket).not.toBe(original.ticket);
    const replacementDownload = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${replacement.ticket}` },
    });
    expect(replacementDownload.status).toBe(200);
    await replacementDownload.arrayBuffer();
  });

  it('keeps browser at three downloads and install-command unlimited', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    const browser = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const browserTicket = (await browser.json() as { ticket: string }).ticket;
    for (let index = 0; index < 3; index += 1) {
      const response = await app.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${browserTicket}` },
      });
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
    expect((await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${browserTicket}` },
    })).status).toBe(401);

    const command = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
      }),
    });
    const commandBody = await command.json() as { ticket: string; ticketId: string; maxConsumes: number | null };
    expect(commandBody.maxConsumes).toBeNull();
    await db.execute(
      'UPDATE controlled_node_enrollments_v2 SET consumed_count = 1000 WHERE id = $1',
      [commandBody.ticketId],
    );
    const thousandAndFirst = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${commandBody.ticket}` },
    });
    expect(thousandAndFirst.status).toBe(200);
    await thousandAndFirst.arrayBuffer();
    const thousandAndSecond = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${commandBody.ticket}` },
    });
    expect(thousandAndSecond.status).toBe(200);
    await thousandAndSecond.arrayBuffer();
  });

  /**
   * The pasted one-liner, end to end.
   *
   * The pieces are covered separately elsewhere; what is only provable here is
   * that they compose: minting must actually persist a code, `/i/:code` must
   * find that row and render a script naming it, and the code must then work as
   * a download credential against the real artifact. A direct row INSERT would
   * skip the mint wiring entirely, which is where a silent break would live.
   */
  it('mints an install command whose code fetches a script and then downloads the artifact', async () => {
    const app = buildApp();
    // The short path is mounted at the root in production, not under /api/enroll.
    app.route('/i', controlledNodeInstallCommandRoutes);
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    const minted = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
      }),
    });
    expect(minted.status).toBe(200);
    const body = await minted.json() as {
      ticketId: string; delivery: string; maxConsumes: number | null;
      installCode?: string; installCommand?: string; installScriptSha256?: string;
    };

    expect(body.delivery).toBe(CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND);
    expect(isControlledNodeInstallCode(body.installCode)).toBe(true);
    expect(body.maxConsumes).toBeNull();
    expect(body.maxConsumes).toBe(
      CONTROLLED_NODE_TICKET_MAX_CONSUMES[CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND],
    );
    const row = await db.queryOne<{ max_consumes: number | null; install_code_hash: string | null }>(
      'SELECT max_consumes, install_code_hash FROM controlled_node_enrollments_v2 WHERE id = $1',
      [body.ticketId],
    );
    // Persisted as a hash; the plaintext code exists only in the response.
    expect(row?.install_code_hash).toBe(sha256(body.installCode!));
    expect(row?.max_consumes).toBeNull();

    // The command is the literal line the operator pastes.
    expect(body.installCommand).toContain(`/i/${body.installCode}`);
    expect(body.installCommand).toMatch(/^curl -fsSL /);
    expect(body.installCommand).toContain('sudo sh');
    // The minted command is what the operator pastes into a root shell. A test
    // that only required `^curl -fsSL ` codified the unpinned form and would
    // have accepted a transport that follows a cross-scheme redirect.
    //
    // The pin must match the origin's own scheme; this harness mints against
    // http://localhost, so asserting a literal `=https` would only prove the
    // test knew the harness, not that the command is pinned at all.
    const mintedScheme = body.installCommand!.includes('https://') ? 'https' : 'http';
    expect(body.installCommand).toContain(`--proto '=${mintedScheme}'`);
    expect(body.installCommand).toContain(`--proto-redir '=${mintedScheme}'`);

    // 1. The pasted command fetches its script.
    const script = await app.request(`/i/${body.installCode}`);
    expect(script.status).toBe(200);
    const scriptBody = await script.text();
    expect(body.installScriptSha256).toBe(sha256(scriptBody));
    expect(scriptBody).toContain(body.installCode!);
    expect(scriptBody).toContain("imcodes_expect_os='linux'");
    // Rendering must not spend a download slot, or probing would exhaust it.
    const afterRender = await db.queryOne<{ consumed_count: number }>(
      'SELECT consumed_count FROM controlled_node_enrollments_v2 WHERE id = $1', [body.ticketId],
    );
    expect(Number(afterRender?.consumed_count)).toBe(0);

    // 2. That same code is what the script posts to download the binary.
    const download = await app.request('/api/enroll/v2/download', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ticket: body.installCode! }).toString(),
    });
    expect(download.status).toBe(200);
    const bytes = Buffer.from(await download.arrayBuffer());
    // A real personalized artifact, carrying the enrolment trailer.
    expect(bytes.length).toBeGreaterThan(FAKE_BINARY.length);
    expect(decodeEnrollmentTrailer(bytes)).not.toBeNull();

    const afterDownload = await db.queryOne<{ consumed_count: number }>(
      'SELECT consumed_count FROM controlled_node_enrollments_v2 WHERE id = $1', [body.ticketId],
    );
    expect(Number(afterDownload?.consumed_count)).toBe(1);
  });

  it('mints Linux Remote Desktop Edition install command when withRemoteDesktop=true, keeps sha256 parity, preserves headless default, and rejects invalid platform flags', async () => {
    const app = buildApp();
    app.route('/i', controlledNodeInstallCommandRoutes);
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    // 1. Linux x64 withRemoteDesktop: true -> /i/:code includes --with-remote-desktop & matching sha256.
    const rdMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2,
        teamId: deskOf(userId),
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
        withRemoteDesktop: true,
      }),
    });
    expect(rdMint.status).toBe(200);
    const rdBody = await rdMint.json() as {
      ticketId: string;
      installCode: string;
      installCommand: string;
      installScriptSha256: string;
      withRemoteDesktop?: boolean;
    };
    expect(rdBody.withRemoteDesktop).toBe(true);
    const rdScript = await app.request(`/i/${rdBody.installCode}`);
    expect(rdScript.status).toBe(200);
    const rdScriptBody = await rdScript.text();
    expect(rdBody.installScriptSha256).toBe(sha256(rdScriptBody));
    expect(rdScriptBody).toContain('--with-remote-desktop');
    expect(rdScriptBody).toContain('IMCODES_INSTALL_REMOTE_DESKTOP=1');

    // 2. Linux x64 default (withRemoteDesktop omitted) stays headless and keeps matching sha256.
    const headlessMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2,
        teamId: deskOf(userId),
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
      }),
    });
    expect(headlessMint.status).toBe(200);
    const headlessBody = await headlessMint.json() as {
      installCode: string;
      installScriptSha256: string;
      withRemoteDesktop?: boolean;
    };
    expect(headlessBody.withRemoteDesktop).toBeUndefined();
    const headlessScript = await app.request(`/i/${headlessBody.installCode}`);
    expect(headlessScript.status).toBe(200);
    const headlessScriptBody = await headlessScript.text();
    expect(headlessBody.installScriptSha256).toBe(sha256(headlessScriptBody));
    expect(headlessScriptBody).not.toContain('--with-remote-desktop');
    expect(headlessScriptBody).not.toContain('IMCODES_INSTALL_REMOTE_DESKTOP');

    // 3. Linux arm64 rejects withRemoteDesktop: true; Windows & macOS reject withRemoteDesktop: false.
    const armInvalid = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        abiProfile: CONTROLLED_NODE_ABI_EDGE,
        version: 2,
        os: 'linux',
        arch: 'arm64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
        withRemoteDesktop: true,
      }),
    });
    expect(armInvalid.status).toBe(400);

    for (const [badOs, badArch] of [['win', 'x64'], ['mac', 'universal']] as const) {
      const desktopInvalid = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({
          abiProfile: CONTROLLED_NODE_ABI_EDGE,
          version: 2,
          os: badOs,
          arch: badArch,
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
          withRemoteDesktop: false,
        }),
      });
      expect(desktopInvalid.status).toBe(400);
    }
  });

  it('produces independent packages, trailers, and durable remote links for Linux x64 Headless vs Remote Desktop', async () => {
    const app = buildApp({ controlledNodeTargetGroupEnabled: 'true' });
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const teamId = `grp_linux_rd_${hex(4)}`;
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'free', $4)`,
      [teamId, 'Linux RD Test Team', userId, Date.now()],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)`,
      [teamId, userId, Date.now()],
    );

    // 1. Browser download: headless vs RD filename + GET /v2/download + POST /v2/install-payload
    const browserHeadless = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'linux',
        arch: 'x64',
      }),
    });
    expect(browserHeadless.status).toBe(200);
    const bhBody = await browserHeadless.json() as { ticket: string; filename: string; withRemoteDesktop?: boolean };
    expect(bhBody.filename).toBe('imcodes-node-linux');
    expect(bhBody.withRemoteDesktop).toBeUndefined();

    const dlHeadless = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${bhBody.ticket}` },
    });
    expect(dlHeadless.status).toBe(200);
    expect(dlHeadless.headers.get('content-disposition')).toBe('attachment; filename="imcodes-node-linux"');
    const headlessTrailer = decodeEnrollmentTrailer(Buffer.from(await dlHeadless.arrayBuffer()))!;
    expect(headlessTrailer.withRemoteDesktop).toBeUndefined();

    const browserRd = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'linux',
        arch: 'x64',
        withRemoteDesktop: true,
      }),
    });
    expect(browserRd.status).toBe(200);
    const brBody = await browserRd.json() as { ticket: string; filename: string; withRemoteDesktop?: boolean };
    expect(brBody.filename).toBe('imcodes-node-linux-desktop');
    expect(brBody.withRemoteDesktop).toBe(true);

    const dlRd = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${brBody.ticket}` },
    });
    expect(dlRd.status).toBe(200);
    expect(dlRd.headers.get('content-disposition')).toBe('attachment; filename="imcodes-node-linux-desktop"');
    const rdTrailer = decodeEnrollmentTrailer(Buffer.from(await dlRd.arrayBuffer()))!;
    expect(rdTrailer.withRemoteDesktop).toBe(true);

    const payloadRdMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'linux',
        arch: 'x64',
        withRemoteDesktop: true,
      }),
    });
    const prBody = await payloadRdMint.json() as { ticket: string };
    const installPayloadRes = await app.request('/api/enroll/v2/install-payload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: prBody.ticket, abiProfile: CONTROLLED_NODE_ABI_MODERN }),
    });
    expect(installPayloadRes.status).toBe(200);
    const installPayload = await installPayloadRes.json() as { filename: string; enrollment: Record<string, unknown> };
    expect(installPayload.filename).toBe('imcodes-node-linux-desktop');
    expect(installPayload.enrollment.withRemoteDesktop).toBe(true);
    expect(validateEnrollmentPayload(installPayload.enrollment).ok).toBe(true);

    // 2. Durable remote_link independence (ungrouped + grouped) & independent revocation
    const mintLink = async (opts: { withRemoteDesktop?: boolean; team?: string }) => {
      const res = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({
          version: 2,
          abiProfile: CONTROLLED_NODE_ABI_MODERN,
          os: 'linux',
          arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
          ...(opts.team ? { teamId: opts.team } : {}),
          ...(opts.withRemoteDesktop ? { withRemoteDesktop: true } : {}),
        }),
      });
      expect(res.status).toBe(200);
      return await res.json() as { ticketId: string; ticket: string; filename: string; withRemoteDesktop?: boolean };
    };

    const ungroupedHeadless1 = await mintLink({});
    const ungroupedRd1 = await mintLink({ withRemoteDesktop: true });
    const ungroupedHeadless2 = await mintLink({});
    const ungroupedRd2 = await mintLink({ withRemoteDesktop: true });
    expect(ungroupedHeadless1.ticketId).not.toBe(ungroupedRd1.ticketId);
    expect(ungroupedHeadless1.ticket).not.toBe(ungroupedRd1.ticket);
    expect(ungroupedHeadless2.ticketId).toBe(ungroupedHeadless1.ticketId);
    expect(ungroupedRd2.ticketId).toBe(ungroupedRd1.ticketId);
    expect(ungroupedHeadless1.filename).toBe('imcodes-node-linux');
    expect(ungroupedRd1.filename).toBe('imcodes-node-linux-desktop');

    const groupedHeadless = await mintLink({ team: teamId });
    const groupedRd = await mintLink({ team: teamId, withRemoteDesktop: true });
    expect(groupedHeadless.ticketId).not.toBe(groupedRd.ticketId);
    expect(groupedHeadless.ticketId).not.toBe(ungroupedHeadless1.ticketId);
    expect(groupedRd.ticketId).not.toBe(ungroupedRd1.ticketId);

    // GET /v2/tickets/remote-links exposes withRemoteDesktop accurately for all four independent links
    const linksRes = await app.request('/api/enroll/v2/tickets/remote-links', {
      headers: { authorization: `Bearer ${o.accountToken}` },
    });
    expect(linksRes.status).toBe(200);
    const { links } = await linksRes.json() as {
      links: Array<{ ticketId: string; withRemoteDesktop?: boolean; targetTeamId: string | null }>;
    };
    const byId = new Map(links.map((item) => [item.ticketId, item]));
    expect(byId.get(ungroupedHeadless1.ticketId)?.withRemoteDesktop).toBe(false);
    expect(byId.get(ungroupedRd1.ticketId)?.withRemoteDesktop).toBe(true);
    expect(byId.get(groupedHeadless.ticketId)?.withRemoteDesktop).toBe(false);
    expect(byId.get(groupedRd.ticketId)?.withRemoteDesktop).toBe(true);

    // Revoking ungrouped headless link leaves ungrouped RD link & grouped links intact
    const revokeHeadless = await app.request('/api/enroll/v2/ticket', {
      method: 'DELETE',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(revokeHeadless.status).toBe(200);
    expect(await revokeHeadless.json()).toEqual({ revoked: true });

    expect((await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ungroupedHeadless1.ticket}` },
    })).status).toBe(401);

    const rdStillActiveDl = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ungroupedRd1.ticket}` },
    });
    expect(rdStillActiveDl.status).toBe(200);
    expect(rdStillActiveDl.headers.get('content-disposition')).toBe('attachment; filename="imcodes-node-linux-desktop"');
    expect(decodeEnrollmentTrailer(Buffer.from(await rdStillActiveDl.arrayBuffer()))?.withRemoteDesktop).toBe(true);

    // Revoking grouped RD by mismatched ticketId edition filter fails closed; matching edition revokes cleanly
    const mismatchById = await app.request('/api/enroll/v2/ticket', {
      method: 'DELETE',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        ticketId: groupedRd.ticketId,
        withRemoteDesktop: false,
      }),
    });
    expect(mismatchById.status).toBe(200);
    expect(await mismatchById.json()).toEqual({ revoked: false });

    const matchById = await app.request('/api/enroll/v2/ticket', {
      method: 'DELETE',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        ticketId: groupedRd.ticketId,
        withRemoteDesktop: true,
      }),
    });
    expect(matchById.status).toBe(200);
    expect(await matchById.json()).toEqual({ revoked: true });

    // Grouped headless link remained intact and can be revoked independently
    expect((await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${groupedHeadless.ticket}` },
    })).status).toBe(200);
  });

  it('fails closed on GET /i/:code for RD tickets when encryption key is unavailable, ciphertext corrupt, or edition mismatches, while serving legacy headless rows deterministically', async () => {
    const app = buildApp();
    app.route('/i', controlledNodeInstallCommandRoutes);
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    // Mint an RD install_command ticket
    const rdMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
        withRemoteDesktop: true,
      }),
    });
    expect(rdMint.status).toBe(200);
    const rdBody = await rdMint.json() as { ticketId: string; installCode: string; installScriptSha256: string };

    // 1. Without BOT_ENCRYPTION_KEY, an RD ticket with encrypted metadata MUST fail closed (503), NEVER return 200 headless script!
    const noKeyApp = new Hono();
    noKeyApp.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = {
        DB: db, SERVER_URL: 'http://localhost', NODE_ENV: 'development',
      };
      await next();
    });
    noKeyApp.route('/i', controlledNodeInstallCommandRoutes);
    const missingKeyRes = await noKeyApp.request(`/i/${rdBody.installCode}`);
    expect(missingKeyRes.status).toBe(503);

    // 2. Legacy/pre-142 headless row without encrypted RD metadata (even without BOT_ENCRYPTION_KEY) deterministically renders headless 200.
    const legacyCode = 'HEADK2345678';
    const legacyEnc = encryptBotConfig({
      enrollCode: hex(32),
      codeHash: sha256(hex(32)),
      os: 'linux',
      arch: 'x64',
      serverUrl: 'http://localhost',
    }, TEST_ENCRYPTION_KEY);
    await db.execute(
      `INSERT INTO controlled_node_enrollments_v2
         (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256, encrypted_code,
          delivery, consumed_count, max_consumes, ticket_expires_at, expires_at, reusable,
          created_at, install_code_hash, abi_profile, abi_variants, with_remote_desktop)
       VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, 'install_command', 0, NULL, $6, NULL, TRUE, $7, $8, 'modern', '{}'::jsonb, FALSE)`,
      [sha256(hex(32)), sha256(hex(32)), userId, sha256(FAKE_BINARY), legacyEnc, Date.now() + 60_000, Date.now(), sha256(legacyCode)],
    );
    const legacyNoKeyRes = await noKeyApp.request(`/i/${legacyCode}`);
    expect(legacyNoKeyRes.status).toBe(200);
    expect(await legacyNoKeyRes.text()).not.toContain('--with-remote-desktop');

    // 3. Column/encrypted metadata edition mismatch fails closed (404), and corrupt ciphertext fails closed (503) — never returns opposite edition!
    await db.execute(
      'UPDATE controlled_node_enrollments_v2 SET with_remote_desktop = FALSE WHERE id = $1',
      [rdBody.ticketId],
    );
    expect((await app.request(`/i/${rdBody.installCode}`)).status).toBe(404);

    await db.execute(
      "UPDATE controlled_node_enrollments_v2 SET with_remote_desktop = TRUE, encrypted_code = 'corrupt-ciphertext' WHERE id = $1",
      [rdBody.ticketId],
    );
    expect((await app.request(`/i/${rdBody.installCode}`)).status).toBe(503);
  });

  it('keeps the default and every unknown delivery on the short browser window', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const browserTtl = CONTROLLED_NODE_TICKET_TTL_MS[CONTROLLED_NODE_TICKET_DELIVERY.BROWSER];

    // Omitted: historical callers must be unaffected.
    const omitted = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(omitted.status).toBe(200);
    const omittedBody = await omitted.json() as { ticketId: string; delivery: string };
    expect(omittedBody.delivery).toBe(CONTROLLED_NODE_TICKET_DELIVERY.BROWSER);
    const omittedRow = await db.queryOne<{ ticket_expires_at: string; created_at: string }>(
      'SELECT ticket_expires_at, created_at FROM controlled_node_enrollments_v2 WHERE id = $1',
      [omittedBody.ticketId],
    );
    expect(Number(omittedRow?.ticket_expires_at) - Number(omittedRow?.created_at)).toBe(browserTtl);

    // A bogus value must be refused outright, never silently widened: the body
    // schema is strict precisely so an attacker cannot invent a longer window.
    const bogus = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64', delivery: 'forever' }),
    });
    expect(bogus.status).toBe(400);
    expect(await bogus.json()).toEqual({ error: 'invalid_body' });
  });

  it('records the daemon a login-screen enrolment was started from, and refuses another user\'s', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    const otherUserId = `u_${hex(4)}`;
    await createUser(db, userId);
    await createUser(db, otherUserId);
    const o = await owner(userId);
    const stranger = await owner(otherUserId);

    // The host link decides which entry a browser steers remote control to, so
    // it must not be assignable to a machine this user does not own.
    const forbidden = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'win', arch: 'x64', hostServerId: stranger.serverId }),
    });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: 'invalid_host_server' });

    const minted = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'win', arch: 'x64', hostServerId: o.serverId }),
    });
    expect(minted.status).toBe(200);
    const { ticketId } = await minted.json() as { ticketId: string };
    const stored = await db.queryOne<{ host_server_id: string | null }>(
      'SELECT host_server_id FROM controlled_node_enrollments_v2 WHERE id = $1',
      [ticketId],
    );
    expect(stored?.host_server_id).toBe(o.serverId);
  });

  it('leaves the host link unset for an ordinary enrolment', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const r = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(r.status).toBe(200);
    const { ticketId } = await r.json() as { ticketId: string };
    const stored = await db.queryOne<{ host_server_id: string | null }>(
      'SELECT host_server_id FROM controlled_node_enrollments_v2 WHERE id = $1',
      [ticketId],
    );
    expect(stored?.host_server_id).toBeNull();
  });

  it('mints a ticket; stores encrypted code + artifact sha; returns raw ticket + meta', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    const r = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(r.status).toBe(200);
    const body = await r.json() as { version: number; ticketId: string; ticket: string; os: string; arch: string; filename: string; sizeBytes: number; sha256: string; maxConsumes: number; expiresAt: number; ownerUserId: string };
    expect(body.version).toBe(2);
    expect(body.ticketId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.ticket).toMatch(/^[0-9a-f]{64}$/);
    expect(body.os).toBe('linux');
    expect(body.arch).toBe('x64');
    expect(body.sizeBytes).toBe(FAKE_BINARY.length);
    expect(body.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(body.maxConsumes).toBe(3);
    expect(body.ownerUserId).toBe(userId);

    // The DB row carries the same sha + a ticket_hash = sha256(ticket) + a
    // code_hash + the encrypted code. The raw ticket / raw code are never
    // persisted.
    const row = await db.queryOne<{
      ticket_hash: string; code_hash: string; encrypted_code: string;
      artifact_sha256: string; used_at: string | null; install_id: string | null;
      node_token_hash: string | null; consumed_count: number;
      reusable: boolean; expires_at: string | null;
    }>(
      `SELECT ticket_hash, code_hash, encrypted_code, artifact_sha256, used_at,
              install_id, node_token_hash, consumed_count, reusable, expires_at
         FROM controlled_node_enrollments_v2 LIMIT 1`,
    );
    expect(row?.ticket_hash).toBe(sha256(body.ticket));
    expect(row?.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.encrypted_code).toBeTruthy();
    expect(row?.encrypted_code).not.toContain(body.ticket);
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    expect(decryptBotConfig(row!.encrypted_code, TEST_ENCRYPTION_KEY).serverUrl).toBe('http://localhost');
    expect(row?.used_at).toBeNull();
    expect(row?.install_id).toBeNull();
    expect(row?.node_token_hash).toBeNull();
    expect(row?.consumed_count).toBe(0);
    expect(row?.reusable).toBe(true);
    expect(row?.expires_at).toBeNull();
  });

  it('rejects requests missing version:2 or arch (400)', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    const r1 = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ os: 'linux', arch: 'x64' }),
    });
    expect(r1.status).toBe(400);

    const r2 = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux' }),
    });
    expect(r2.status).toBe(400);
  });

  it('reads sha + size from the CI nested sidecar manifest', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const r = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(r.status).toBe(200);
    const body = await r.json() as { sha256: string };
    expect(body.sha256).toBe(sha256(FAKE_BINARY));

    // The persisted manifest must be tagged source=manifest_json.
    const m = await db.queryOne<{ source: string }>('SELECT source FROM controlled_node_artifact_manifests WHERE os = $1 AND arch = $2', ['linux', 'x64']);
    expect(m?.source).toBe('manifest_json');
  });

  it('fails closed when the sidecar manifest is missing', async () => {
    await rm(join(exeDir, 'imcodes-node-linux.manifest.json'), { force: true });
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const r = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(r.status).toBe(503);
  });

  it('fails closed when the sidecar manifest omits the runtime build version', async () => {
    await writeFile(join(exeDir, 'imcodes-node-linux.manifest.json'), JSON.stringify({
      schemaVersion: 1,
      artifact: {
        fileName: 'imcodes-node-linux',
        os: 'linux',
        arch: 'x64',
        size: FAKE_BINARY.length,
        sha256: sha256(FAKE_BINARY),
      },
      build: { commit: 'a'.repeat(40) },
    }));
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const r = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(r.status).toBe(503);
  });

  it('fails closed when the sidecar manifest path is a symlink', async () => {
    const manifestPath = join(exeDir, 'imcodes-node-linux.manifest.json');
    const targetPath = join(exeDir, 'linux-manifest-target.json');
    await rename(manifestPath, targetPath);
    await symlink(targetPath, manifestPath);
    try {
      const app = buildApp();
      const userId = `u_${hex(4)}`;
      await createUser(db, userId);
      const o = await owner(userId);
      const r = await app.request('/api/enroll/v2/ticket', {
        method: 'POST', headers: ticketHeaders(userId, o),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
      });
      expect(r.status).toBe(503);
    } finally {
      await rm(manifestPath, { force: true });
      await rm(targetPath, { force: true });
    }
  });

  it('fails closed when the artifact path is a symlink', async () => {
    if (process.platform === 'win32') return;
    const artifactPath = join(exeDir, 'imcodes-node-linux');
    const targetPath = join(exeDir, 'linux-artifact-target');
    await rename(artifactPath, targetPath);
    await symlink(targetPath, artifactPath);
    try {
      const app = buildApp();
      const userId = `u_${hex(4)}`;
      await createUser(db, userId);
      const o = await owner(userId);
      const r = await app.request('/api/enroll/v2/ticket', {
        method: 'POST', headers: ticketHeaders(userId, o),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
      });
      expect(r.status).toBe(503);
    } finally {
      await rm(artifactPath, { force: true });
      await rename(targetPath, artifactPath);
    }
  });

  it('fails closed when artifact bytes do not match the manifest digest', async () => {
    await writeFile(join(exeDir, 'imcodes-node-linux'), Buffer.from('tampered'));
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const r = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(r.status).toBe(503);
    await writeFile(join(exeDir, 'imcodes-node-linux'), FAKE_BINARY);
  });

  it('returns 503 when IMCODES_NODE_EXE_DIR is not configured', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const saved = process.env.IMCODES_NODE_EXE_DIR;
    delete process.env.IMCODES_NODE_EXE_DIR;
    try {
      const r = await app.request('/api/enroll/v2/ticket', {
        method: 'POST', headers: ticketHeaders(userId, o),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
      });
      expect(r.status).toBe(503);
    } finally {
      process.env.IMCODES_NODE_EXE_DIR = saved;
    }
  });

  it('rejects non-HTTPS origin in production (403)', async () => {
    process.env.NODE_ENV = 'production';
    const app = buildApp({ serverUrl: 'http://insecure.example.com' });
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const r = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(r.status).toBe(403);
  });

  it('requires an explicitly configured canonical SERVER_URL in production', async () => {
    process.env.NODE_ENV = 'production';
    const app = buildApp({ serverUrl: null });
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const response = await app.request('https://request-host.example/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(response.status).toBe(403);
  });

  it('reuses BOT_ENCRYPTION_KEY for production ticket mint and download', async () => {
    process.env.NODE_ENV = 'production';
    const app = buildApp({ serverUrl: 'https://legacy-deployment.example' });
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(mint.status).toBe(200);
    const { ticket } = await mint.json() as { ticket: string };

    const download = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(download.status).toBe(200);
    const downloaded = Buffer.from(await download.arrayBuffer());
    expect(downloaded.subarray(0, FAKE_BINARY.length)).toEqual(FAKE_BINARY);
    expect(decodeEnrollmentTrailer(downloaded)?.serverUrl).toBe('https://legacy-deployment.example');
  });
});

// ─────────────────────────── GET /v2/download ───────────────────────────

describe('GET|POST /api/enroll/v2/download (ticket + streaming)', () => {
  it('gzip-encodes the personalized stream on demand without changing the downloaded executable', async () => {
    const app = buildApp();
    await writeFile(join(exeDir, 'imcodes-node-linux'), COMPRESSIBLE_FAKE_BINARY);
    await writeManifest('imcodes-node-linux', 'linux', 'x64', COMPRESSIBLE_FAKE_BINARY);
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(mint.status).toBe(200);
    const { ticket } = await mint.json() as { ticket: string };

    const response = await app.request('/api/enroll/v2/download', {
      headers: {
        authorization: `Bearer ${ticket}`,
        [ACCEPT_ENCODING_HEADER]: CONTROLLED_NODE_ARTIFACT_COMPRESSION_ENCODING,
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get(CONTENT_ENCODING_HEADER)).toBe(CONTROLLED_NODE_ARTIFACT_COMPRESSION_ENCODING);
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('vary')).toContain(ACCEPT_ENCODING_HEADER);

    const downloaded = gunzipSync(Buffer.from(await response.arrayBuffer()));
    expect(downloaded.subarray(0, COMPRESSIBLE_FAKE_BINARY.length)).toEqual(COMPRESSIBLE_FAKE_BINARY);
    expect(decodeEnrollmentTrailer(downloaded)?.serverUrl).toBe('http://localhost');
  });

  it('personalizes a signed Windows PE inside its certificate table and preserves reversible signed bytes', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'win', arch: 'x64' }),
    });
    expect(mint.status).toBe(200);
    const { ticket } = await mint.json() as { ticket: string };
    const response = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(response.status).toBe(200);
    const personalized = Buffer.from(await response.arrayBuffer());
    expect(Number(response.headers.get('content-length'))).toBe(personalized.length);
    const decoded = decodeEnrollmentTrailerWithRange(personalized);
    expect(decoded?.blob.serverUrl).toBe('http://localhost');
    const restore = inspectWindowsAuthenticodeEnrollmentContainer(
      personalized.subarray(0, Math.min(personalized.length, 4096)),
      personalized.length,
      personalized,
      0,
      decoded!.trailerStart,
      decoded!.trailerLength,
    );
    expect(restore).not.toBeNull();
    const restored = Buffer.from(personalized.subarray(0, restore!.signedArtifactSize));
    restored.writeUInt32LE(restore!.originalCertificateTableSize, restore!.sizeFieldOffset);
    expect(restored).toEqual(FAKE_WINDOWS_SIGNED_PE);
  });

  it('admits at most three concurrent streams, hashes once, and closes every pinned handle', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { ticket } = await mint.json() as { ticket: string };

    const responses = await Promise.all(Array.from({ length: 50 }, () => app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}` },
    })));
    const successful = responses.filter((response) => response.status === 200);
    expect(successful).toHaveLength(3);
    expect(responses.filter((response) => response.status === 401)).toHaveLength(47);
    expect(artifactCatalog.getDiagnostics()).toEqual({ fullHashCount: 1, activePinnedHandles: 3 });
    await Promise.all(successful.map((response) => response.arrayBuffer()));
    expect(artifactCatalog.getDiagnostics()).toEqual({ fullHashCount: 1, activePinnedHandles: 0 });

    const row = await db.queryOne<{ consumed_count: number }>(
      'SELECT consumed_count FROM controlled_node_enrollments_v2 LIMIT 1',
    );
    expect(row?.consumed_count).toBe(3);
    const attempts = await db.queryOne<{ committed: number; reserved: number }>(
      `SELECT
         count(*) FILTER (WHERE state = 'committed')::int AS committed,
         count(*) FILTER (WHERE state = 'reserved')::int AS reserved
       FROM controlled_node_download_attempts`,
    );
    expect(attempts).toEqual({ committed: 3, reserved: 0 });
  });

  it('client cancellation after response commitment consumes once and closes the descriptor', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { ticket } = await mint.json() as { ticket: string };
    const response = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(artifactCatalog.getDiagnostics().activePinnedHandles).toBe(0);
    const state = await db.queryOne<{ state: string }>(
      'SELECT state FROM controlled_node_download_attempts LIMIT 1',
    );
    expect(state?.state).toBe('committed');
    const row = await db.queryOne<{ consumed_count: number }>(
      'SELECT consumed_count FROM controlled_node_enrollments_v2 LIMIT 1',
    );
    expect(row?.consumed_count).toBe(1);
  });

  it('keeps a committed attempt consumed and closes exactly once when artifact streaming fails', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { ticket } = await mint.json() as { ticket: string };
    const verified = await artifactCatalog.ensureVerified(exeDir, 'linux', 'x64');
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error('fixture artifact was not verified');

    const close = vi.fn(async () => {});
    const failingHandle = {
      read: vi.fn(async () => { throw new Error('injected artifact read failure'); }),
      close,
    };
    vi.spyOn(artifactCatalog, 'openPinned').mockResolvedValue({
      descriptor: verified.descriptor,
      handle: failingHandle as never,
      close: makeSafeCloseOnce(failingHandle as never),
    });

    const response = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(response.status).toBe(200);
    await expect(response.arrayBuffer()).rejects.toThrow(/injected artifact read failure/);
    expect(close).toHaveBeenCalledTimes(1);
    const attempt = await db.queryOne<{ state: string }>(
      'SELECT state FROM controlled_node_download_attempts LIMIT 1',
    );
    expect(attempt?.state).toBe('committed');
    const row = await db.queryOne<{ consumed_count: number }>(
      'SELECT consumed_count FROM controlled_node_enrollments_v2 LIMIT 1',
    );
    expect(row?.consumed_count).toBe(1);
  });

  it('audit failure rolls back commit and releases the reserved retry budget', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { ticket } = await mint.json() as { ticket: string };
    await db.exec(`
      CREATE OR REPLACE FUNCTION reject_controlled_node_consume_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'enroll.v2.ticket.consume' THEN
          RAISE EXCEPTION 'consume audit unavailable';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER reject_controlled_node_consume_audit_trigger
        BEFORE INSERT ON audit_log
        FOR EACH ROW EXECUTE FUNCTION reject_controlled_node_consume_audit();
    `);
    try {
      const response = await app.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${ticket}` },
      });
      expect(response.status).toBe(503);
      expect(artifactCatalog.getDiagnostics().activePinnedHandles).toBe(0);
      const row = await db.queryOne<{ consumed_count: number }>(
        'SELECT consumed_count FROM controlled_node_enrollments_v2 LIMIT 1',
      );
      expect(row?.consumed_count).toBe(0);
      const attempt = await db.queryOne<{ state: string }>(
        'SELECT state FROM controlled_node_download_attempts LIMIT 1',
      );
      expect(attempt?.state).toBe('released');
    } finally {
      await db.exec(`
        DROP TRIGGER IF EXISTS reject_controlled_node_consume_audit_trigger ON audit_log;
        DROP FUNCTION IF EXISTS reject_controlled_node_consume_audit();
      `);
    }
  });

  it('streams base + trailer with the SAME encrypted_code on every retry', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { ticket } = await mint.json() as { ticket: string };

    const r1 = await (await app.request('http://first-request-host.invalid/api/enroll/v2/download', { headers: { authorization: `Bearer ${ticket}` } })).arrayBuffer();
    const r2 = await (await app.request('http://second-request-host.invalid/api/enroll/v2/download', { headers: { authorization: `Bearer ${ticket}` } })).arrayBuffer();
    const r3 = await (await app.request('http://third-request-host.invalid/api/enroll/v2/download', { headers: { authorization: `Bearer ${ticket}` } })).arrayBuffer();
    expect(new Uint8Array(r1)).toEqual(new Uint8Array(r2));
    expect(new Uint8Array(r2)).toEqual(new Uint8Array(r3));

    // Each byte slice contains the same enrollment trailer — i.e. the SAME
    // decrypted enrollment code reused across all retries (because the
    // encrypted_code column is unchanged).
    const arr1 = new Uint8Array(r1);
    const tail = Buffer.from(arr1.slice(arr1.length - 40)).toString('ascii');
    expect(tail).toContain('IMCODESENROLL');
    expect(decodeEnrollmentTrailer(Buffer.from(arr1))?.serverUrl).toBe('http://localhost');

    // consumed_count must equal max_consumes (3) after three successes.
    const row = await db.queryOne<{ consumed_count: number; consumed_at: string | null }>(
      'SELECT consumed_count, consumed_at FROM controlled_node_enrollments_v2 LIMIT 1',
    );
    expect(row?.consumed_count).toBe(3);
    expect(row?.consumed_at).not.toBeNull();

    // The encrypted_code column has NOT changed across retries — same bytes.
    const c1 = await db.queryOne<{ encrypted_code: string }>('SELECT encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1');
    const c2 = await db.queryOne<{ encrypted_code: string }>('SELECT encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1');
    expect(c1?.encrypted_code).toBe(c2?.encrypted_code);
  });

  it('returns 401 on the 4th retry (consume_count exceeded)', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { ticket } = await mint.json() as { ticket: string };
    for (let i = 0; i < 3; i++) {
      const r = await app.request('/api/enroll/v2/download', { headers: { authorization: `Bearer ${ticket}` } });
      expect(r.status).toBe(200);
      await r.arrayBuffer();
    }
    const r4 = await app.request('/api/enroll/v2/download', { headers: { authorization: `Bearer ${ticket}` } });
    expect(r4.status).toBe(401);
  });

  it('returns 416 on Range header WITHOUT incrementing consume_count', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { ticket } = await mint.json() as { ticket: string };
    const r = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}`, range: 'bytes=0-10' },
    });
    expect(r.status).toBe(416);

    // Critical: consume_count must still be 0 — Range does NOT burn a retry.
    const row = await db.queryOne<{ consumed_count: number }>(
      'SELECT consumed_count FROM controlled_node_enrollments_v2 LIMIT 1',
    );
    expect(row?.consumed_count).toBe(0);

    // And a subsequent non-Range GET must still succeed.
    const r2 = await app.request('/api/enroll/v2/download', { headers: { authorization: `Bearer ${ticket}` } });
    expect(r2.status).toBe(200);
    await r2.arrayBuffer();
  });

  it('returns 401 for missing / invalid bearer (consume_count untouched)', async () => {
    const app = buildApp();
    const r1 = await app.request('/api/enroll/v2/download');
    expect(r1.status).toBe(401);
    const r2 = await app.request('/api/enroll/v2/download', { headers: { authorization: 'Bearer not-hex' } });
    expect(r2.status).toBe(401);
  });

  it('rejects an expired five-minute download ticket', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { ticket } = await mint.json() as { ticket: string };
    await db.execute('UPDATE controlled_node_enrollments_v2 SET ticket_expires_at = $1', [Date.now() - 1]);
    const response = await app.request('/api/enroll/v2/download', { headers: { authorization: `Bearer ${ticket}` } });
    expect(response.status).toBe(401);
  });

  it('does not consume retry budget when artifact verification fails before streaming', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { ticket } = await mint.json() as { ticket: string };
    await writeFile(join(exeDir, 'imcodes-node-linux'), Buffer.from('tampered-after-mint'));
    const response = await app.request('/api/enroll/v2/download', { headers: { authorization: `Bearer ${ticket}` } });
    expect(response.status).toBe(503);
    const row = await db.queryOne<{ consumed_count: number }>('SELECT consumed_count FROM controlled_node_enrollments_v2 LIMIT 1');
    expect(row?.consumed_count).toBe(0);
    await writeFile(join(exeDir, 'imcodes-node-linux'), FAKE_BINARY);
  });

  it('streams the same verified file descriptor when the artifact path is replaced after response creation', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { ticket } = await mint.json() as { ticket: string };
    const response = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(response.status).toBe(200);

    const artifactPath = join(exeDir, 'imcodes-node-linux');
    const verifiedPath = join(exeDir, 'imcodes-node-linux.verified-open');
    await rename(artifactPath, verifiedPath);
    await writeFile(artifactPath, Buffer.from('REPLACEMENT_BYTES_MUST_NOT_BE_SERVED'));
    try {
      const body = Buffer.from(await response.arrayBuffer());
      expect(body.subarray(0, FAKE_BINARY.length)).toEqual(FAKE_BINARY);
    } finally {
      await rm(artifactPath, { force: true });
      await rename(verifiedPath, artifactPath);
    }
  });

  it('uses the canonical HTTPS SERVER_URL embedded at mint regardless of download Host', async () => {
    process.env.NODE_ENV = 'production';
    const app = buildApp({ serverUrl: 'https://canonical.example' });
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('https://mint-host.invalid/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(mint.status).toBe(200);
    const { ticket } = await mint.json() as { ticket: string };
    const download = await app.request('https://different-download-host.invalid/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(download.status).toBe(200);
    const body = Buffer.from(await download.arrayBuffer());
    expect(decodeEnrollmentTrailer(body)?.serverUrl).toBe('https://canonical.example');
  });

  it.each([
    ['linux', 'imcodes-node-linux'],
    ['win', 'imcodes-node.exe'],
  ])('assembles %s in the bootstrap page byte-for-byte with the legacy download', async (os, filename) => {
    const app = buildApp();
    const pageResponse = await app.request('/api/enroll/v2/bootstrap');
    expect(pageResponse.status).toBe(200);
    const csp = pageResponse.headers.get('content-security-policy');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self' https://dl.im.codes https://github.com https://release-assets.githubusercontent.com https://objects.githubusercontent.com;");
    expect(csp).toContain("navigate-to 'self' blob:");
    expect(pageResponse.headers.get('cache-control')).toContain('no-store');
    expect(pageResponse.headers.get('referrer-policy')).toBe('no-referrer');

    const userId = 'u_' + hex(4);
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os, arch: 'x64' }),
    });
    expect(mint.status).toBe(200);
    const { ticket } = await mint.json() as { ticket: string };
    const page = runBootstrapPage(await pageResponse.text(), { fragment: '#ticket=' + ticket });
    const exchange = page.requests[0]!;
    expect(exchange.url).toBe(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH);
    const init = { method: exchange.method, headers: Object.fromEntries(exchange.requestHeaders), body: exchange.body };
    const exchangeResponse = await app.request(exchange.url, init);
    expect(exchangeResponse.status).toBe(200);
    const payload = await exchangeResponse.json() as ControlledNodeInstallPayloadResponse;
    expect(payload.filename).toBe(filename);
    expect(payload.fallbackArtifactUrls).toBeUndefined();
    exchange.finish(200, payload);

    await vi.waitFor(() => expect(page.requests).toHaveLength(2));
    const bare = await app.request(page.requests[1]!.url);
    expect(bare.status).toBe(200);
    page.requests[1]!.finish(200, await bare.arrayBuffer());
    await vi.waitFor(() => expect(page.createdBlobs).toHaveLength(1));
    expect(page.anchors[0]?.download).toBe(filename);
    const assembled = Buffer.from(await page.createdBlobs[0]!.arrayBuffer());

    const legacy = await app.request('/api/enroll/v2/download', init);
    expect(legacy.status).toBe(200);
    expect(assembled).toEqual(Buffer.from(await legacy.arrayBuffer()));
    const decoded = decodeEnrollmentTrailerWithRange(assembled)!;
    expect(decoded.blob).toEqual(payload.enrollment);
    if (os === 'win') {
      const restore = inspectWindowsAuthenticodeEnrollmentContainer(
        assembled.subarray(0, 4096), assembled.length, assembled, 0, decoded.trailerStart, decoded.trailerLength,
      );
      expect(restore?.signedArtifactSize).toBe(FAKE_WINDOWS_SIGNED_PE.length);
    }

    const redeem = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        enrollToken: decoded.blob.enrollToken,
        installId: 'bootstrap-' + hex(8),
        nodeTokenHash: sha256(hex(32)),
        hostname: 'bootstrap-host',
        os,
        arch: 'x64',
      }),
    });
    expect(redeem.status).toBe(200);
  });
});

// ─────────────────────────── POST /v2/redeem ───────────────────────────

describe('POST /api/enroll/v2/redeem (atomic claim + idempotent + mismatch → 409)', () => {
  it('rejects caller-supplied nodeId instead of allowing a claim', async () => {
    const app = buildApp();
    const r = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        enrollToken: `missing-${hex(8)}`,
        installId: `inst-${hex(4)}`,
        nodeTokenHash: sha256(hex(16)),
        hostname: 'caller-host',
        os: 'linux',
        arch: 'x64',
        nodeId: '1234567890',
      }),
    });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'invalid_body' });
  });

  it('unknown enroll token returns the same generic redeem failure', async () => {
    const app = buildApp();
    const r = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        enrollToken: `missing-${hex(8)}`,
        installId: `inst-${hex(4)}`,
        nodeTokenHash: sha256(hex(16)),
        hostname: 'h',
        os: 'linux',
        arch: 'x64',
      }),
    });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: 'redeem_failed' });
  });

  it('atomically binds a per-machine identity while the reusable installer remains unexpired', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { ticket: _t } = await mint.json() as { ticket: string };

    // Retrieve the raw enrollment code by decrypting the encrypted_code cell.
    const row = await db.queryOne<{ encrypted_code: string; code_hash: string }>(
      'SELECT encrypted_code, code_hash FROM controlled_node_enrollments_v2 LIMIT 1',
    );
    const encryptionKey = TEST_ENCRYPTION_KEY;
    // Use the route helper via a tiny in-test decrypt using crypto module.
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const decrypted = decryptBotConfig(row!.encrypted_code, encryptionKey);
    const enrollCode = decrypted.enrollCode;

    const installId = `inst-${hex(4)}`;
    const nodeToken = hex(16);
    const r = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        enrollToken: enrollCode,
        installId,
        nodeTokenHash: sha256(nodeToken),
        hostname: 'h',
        os: 'linux',
        arch: 'x64',
      }),
    });
    expect(r.status).toBe(200);
    const body = await r.json() as { serverId: string; nodeId: string; refName?: string; version: number; nodeRole: string; token?: string };
    expect(body.version).toBe(2);
    expect(body.token).toBeUndefined(); // audit: no raw token returned
    expect(body.nodeRole).toBe('controlled');
    expect(isControlledNodeId(body.nodeId)).toBe(true);
    expect(body.refName).toBeUndefined();
    const storedIdentity = await db.queryOne<{ ref_name: string | null; display_name: string | null }>(
      'SELECT ref_name, display_name FROM servers WHERE id = $1',
      [body.serverId],
    );
    expect(storedIdentity).toEqual({ ref_name: null, display_name: 'h (linux)' });

    const installer = await db.queryOne<{ reusable: boolean; expires_at: string | null; used_at: string | null }>(
      'SELECT reusable, expires_at, used_at FROM controlled_node_enrollments_v2 LIMIT 1',
    );
    expect(installer).toEqual({ reusable: true, expires_at: null, used_at: null });

    // Machine identity is atomically bound in its own install row.
    const bound = await db.queryOne<{ install_id: string; node_token_hash: string; redeemed_server_id: string }>(
      'SELECT install_id, node_token_hash, redeemed_server_id FROM controlled_node_enrollment_installs LIMIT 1',
    );
    expect(bound?.install_id).toBe(installId);
    expect(bound?.node_token_hash).toBe(sha256(nodeToken));
    expect(bound?.redeemed_server_id).toBe(body.serverId);
  });

  it('keeps nodeId independent of hostname, never mints/reuses an alias, and replays the same identity', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const row = await db.queryOne<{ encrypted_code: string }>('SELECT encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1');
    const enrollCode = decryptBotConfig(row!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode;

    const installId = `inst-${hex(4)}`;
    const nodeTokenHash = sha256(hex(16));
    const legacyServerId = hex(8);
    await db.execute(
      `INSERT INTO servers
         (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled,
          os, arch, node_id, ref_name, display_name)
       VALUES ($1, $2, 'legacy-controlled', $3, 'offline', $4, $5, TRUE,
               'linux', 'x64', $6, 'h', 'Legacy H')`,
      [legacyServerId, userId, sha256(hex(16)), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );
    const payload = {
      version: 2 as const, enrollToken: enrollCode, installId, nodeTokenHash,
      hostname: 'h', os: 'linux', arch: 'x64',
    };

    const r1 = await app.request('/api/enroll/v2/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    const changedHostnamePayload = { ...payload, hostname: 'completely-different-host' };
    const r2 = await app.request('/api/enroll/v2/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(changedHostnamePayload) });
    const r3 = await app.request('/api/enroll/v2/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...payload, hostname: '另一台机器' }) });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    const b1 = await r1.json() as { serverId: string; nodeId: string; refName?: string; displayName: string };
    const b2 = await r2.json() as { serverId: string; nodeId: string; refName?: string; displayName: string };
    const b3 = await r3.json() as { serverId: string; nodeId: string; refName?: string; displayName: string };
    expect(b2.serverId).toBe(b1.serverId);
    expect(b3.serverId).toBe(b1.serverId);
    expect(isControlledNodeId(b1.nodeId)).toBe(true);
    expect(b2.nodeId).toBe(b1.nodeId);
    expect(b3.nodeId).toBe(b1.nodeId);
    expect([b1.refName, b2.refName, b3.refName]).toEqual([undefined, undefined, undefined]);
    expect([b1.displayName, b2.displayName, b3.displayName]).toEqual(['h (linux)', 'h (linux)', 'h (linux)']);

    const identities = await db.query<{ id: string; node_id: string; ref_name: string | null }>(
      `SELECT id, node_id, ref_name FROM servers
        WHERE user_id = $1 AND node_role = 'controlled'
        ORDER BY id`,
      [userId],
    );
    expect(identities.find((row) => row.id === legacyServerId)?.ref_name).toBe('h');
    expect(identities.find((row) => row.id === b1.serverId)?.ref_name).toBeNull();

    // A pre-migration alias is read-only compatibility data: replay may report
    // it, but the caller's new hostname neither replaces nor retargets it.
    await db.execute('UPDATE servers SET ref_name = $2 WHERE id = $1', [b1.serverId, 'old-host-alias']);
    const legacyReplay = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, hostname: 'caller-cannot-retarget-alias' }),
    });
    expect(legacyReplay.status).toBe(200);
    expect(await legacyReplay.json()).toMatchObject({
      serverId: b1.serverId,
      nodeId: b1.nodeId,
      refName: 'old-host-alias',
    });
    expect(await db.queryOne<{ ref_name: string | null }>(
      'SELECT ref_name FROM servers WHERE id = $1',
      [b1.serverId],
    )).toEqual({ ref_name: 'old-host-alias' });

    // Replays created only one new server alongside the seeded legacy node.
    const count = await db.queryOne<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM servers WHERE user_id = $1 AND node_role = 'controlled'",
      [userId],
    );
    expect(count?.n).toBe('2');
  });

  it('fails closed when an idempotent replay encounters a NULL or malformed stored nodeId', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const enrollment = await db.queryOne<{ encrypted_code: string }>(
      'SELECT encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1',
    );
    const payload = {
      version: 2 as const,
      enrollToken: decryptBotConfig(enrollment!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode,
      installId: `corrupt-${hex(4)}`,
      nodeTokenHash: sha256(hex(16)),
      hostname: 'corrupt-replay-host',
      os: 'linux',
      arch: 'x64',
    };
    const created = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    expect(created.status).toBe(200);
    const identity = await created.json() as { serverId: string; nodeId: string };
    const migration086 = await readFile(
      new URL('../src/db/migrations/086_controlled_node_identity_not_null.sql', import.meta.url),
      'utf8',
    );

    // Simulate a database serving between deployed 085 and 086. The production
    // invariant is restored in finally; the route must reject both corrupt
    // representations rather than echoing equality-to-self as a valid replay.
    await db.execute('ALTER TABLE servers DROP CONSTRAINT servers_controlled_node_id_check');
    try {
      for (const storedNodeId of [null, 'not-a-node-id']) {
        await db.execute('UPDATE servers SET node_id = $2 WHERE id = $1', [identity.serverId, storedNodeId]);
        const replay = await app.request('/api/enroll/v2/redeem', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
        });
        expect(replay.status).toBe(500);
        expect(await replay.json()).toEqual({ error: 'redeem_failed' });
      }
    } finally {
      await db.execute('UPDATE servers SET node_id = $2 WHERE id = $1', [identity.serverId, identity.nodeId]);
      await db.execute(migration086);
    }
  });

  it('rolls back the real redeem transaction when all bounded nodeId attempts collide', async () => {
    const normalApp = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await normalApp.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const enrollment = await db.queryOne<{
      id: string;
      encrypted_code: string;
      used_at: string | null;
      install_id: string | null;
      node_token_hash: string | null;
      redeemed_server_id: string | null;
    }>(
      `SELECT id, encrypted_code, used_at, install_id, node_token_hash, redeemed_server_id
         FROM controlled_node_enrollments_v2 LIMIT 1`,
    );
    await db.execute(
      `INSERT INTO servers
         (id, user_id, name, token_hash, status, created_at, node_role, node_id)
       VALUES ($1, $2, 'collision-sentinel', 'hash', 'offline', $3, $4, $5)`,
      [`collision_${hex(6)}`, userId, Date.now(), NODE_ROLE.CONTROLLED, CONTROLLED_NODE_ID_MIN],
    );
    const beforeServers = await db.queryOne<{ count: number }>(
      'SELECT count(*)::int AS count FROM servers WHERE user_id = $1', [userId],
    );
    const beforeInstalls = await db.queryOne<{ count: number }>(
      'SELECT count(*)::int AS count FROM controlled_node_enrollment_installs WHERE enrollment_id = $1',
      [enrollment!.id],
    );
    const collidingApp = buildApp({
      controlledNodeIdRandomBytes: (size) => new Uint8Array(size),
    });
    const response = await collidingApp.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        enrollToken: decryptBotConfig(enrollment!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode,
        installId: `exhaust-${hex(4)}`,
        nodeTokenHash: sha256(hex(16)),
        hostname: 'collision-host',
        os: 'linux',
        arch: 'x64',
      }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'redeem_failed' });
    expect(await db.queryOne<{ count: number }>(
      'SELECT count(*)::int AS count FROM servers WHERE user_id = $1', [userId],
    )).toEqual(beforeServers);
    expect(await db.queryOne<{ count: number }>(
      'SELECT count(*)::int AS count FROM controlled_node_enrollment_installs WHERE enrollment_id = $1',
      [enrollment!.id],
    )).toEqual(beforeInstalls);
    expect(await db.queryOne<{
      used_at: string | null;
      install_id: string | null;
      node_token_hash: string | null;
      redeemed_server_id: string | null;
    }>(
      `SELECT used_at, install_id, node_token_hash, redeemed_server_id
         FROM controlled_node_enrollments_v2 WHERE id = $1`,
      [enrollment!.id],
    )).toEqual({
      used_at: enrollment!.used_at,
      install_id: enrollment!.install_id,
      node_token_hash: enrollment!.node_token_hash,
      redeemed_server_id: enrollment!.redeemed_server_id,
    });
  });

  it('serializes concurrent redemption of the same installer/install identity', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const row = await db.queryOne<{ encrypted_code: string }>('SELECT encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1');
    const payload = {
      version: 2 as const,
      enrollToken: decryptBotConfig(row!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode,
      installId: `concurrent-${hex(4)}`,
      nodeTokenHash: sha256(hex(16)),
      hostname: 'concurrent-host',
      os: 'linux',
      arch: 'x64',
    };
    const responses = await Promise.all(Array.from({ length: 8 }, () => app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })));
    expect(responses.every((response) => response.status === 200)).toBe(true);
    const identities = await Promise.all(responses.map(async (response) => (
      await response.json() as { serverId: string; nodeId: string }
    )));
    const serverIds = new Set(identities.map((identity) => identity.serverId));
    const nodeIds = new Set(identities.map((identity) => identity.nodeId));
    expect(serverIds.size).toBe(1);
    expect(nodeIds.size).toBe(1);
    expect(isControlledNodeId(identities[0]?.nodeId)).toBe(true);
    const count = await db.queryOne<{ n: string }>(
      'SELECT COUNT(*)::text AS n FROM controlled_node_enrollment_installs',
    );
    expect(count?.n).toBe('1');
  });

  it('mismatch (same installId, different nodeTokenHash) returns generic 409 redeem failure', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const row = await db.queryOne<{ encrypted_code: string }>('SELECT encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1');
    const enrollCode = decryptBotConfig(row!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode;
    const installId = `inst-${hex(4)}`;
    const originalHash = sha256(hex(16));

    const r1 = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId, nodeTokenHash: originalHash, hostname: 'h', os: 'linux', arch: 'x64' }),
    });
    expect(r1.status).toBe(200);

    const r2 = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId, nodeTokenHash: sha256(hex(16)), hostname: 'h', os: 'linux', arch: 'x64' }),
    });
    expect(r2.status).toBe(409);
    expect(await r2.json()).toEqual({ error: 'redeem_failed' });
  });

  it('different installIds with different token hashes create independent nodes from one package', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const row = await db.queryOne<{ encrypted_code: string }>('SELECT encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1');
    const enrollCode = decryptBotConfig(row!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode;
    const firstNodeTokenHash = sha256(hex(16));
    const r1 = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId: 'inst-A', nodeTokenHash: firstNodeTokenHash, hostname: 'h-a', os: 'linux', arch: 'x64' }),
    });
    expect(r1.status).toBe(200);
    const first = await r1.json() as { serverId: string };
    const secondNodeTokenHash = sha256(hex(16));
    const r2 = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId: 'inst-B', nodeTokenHash: secondNodeTokenHash, hostname: 'h-b', os: 'linux', arch: 'x64' }),
    });
    expect(r2.status).toBe(200);
    const second = await r2.json() as { serverId: string };
    expect(second.serverId).not.toBe(first.serverId);

    const installs = await db.query<{ install_id: string; node_token_hash: string; redeemed_server_id: string }>(
      `SELECT install_id, node_token_hash, redeemed_server_id
         FROM controlled_node_enrollment_installs
        ORDER BY install_id`,
    );
    expect(installs).toEqual([
      { install_id: 'inst-A', node_token_hash: firstNodeTokenHash, redeemed_server_id: first.serverId },
      { install_id: 'inst-B', node_token_hash: secondNodeTokenHash, redeemed_server_id: second.serverId },
    ]);
  });

  it('rejects reusing one node token hash for another install under the same package', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const row = await db.queryOne<{ encrypted_code: string }>('SELECT encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1');
    const enrollCode = decryptBotConfig(row!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode;
    const nodeTokenHash = sha256(hex(16));
    const first = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId: 'inst-A', nodeTokenHash, hostname: 'h-a', os: 'linux', arch: 'x64' }),
    });
    expect(first.status).toBe(200);
    const second = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId: 'inst-B', nodeTokenHash, hostname: 'h-b', os: 'linux', arch: 'x64' }),
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'redeem_failed' });
  });

  it('keeps a downloaded reusable package valid after its short-lived download ticket expires', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const row = await db.queryOne<{ encrypted_code: string; reusable: boolean; expires_at: string | null }>(
      'SELECT encrypted_code, reusable, expires_at FROM controlled_node_enrollments_v2 LIMIT 1',
    );
    expect(row?.reusable).toBe(true);
    expect(row?.expires_at).toBeNull();
    const enrollCode = decryptBotConfig(row!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode;
    await db.execute(
      'UPDATE controlled_node_enrollments_v2 SET ticket_expires_at = $1, consumed_at = $1',
      [Date.now() - 30 * 24 * 60 * 60 * 1000],
    );

    const redeem = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        enrollToken: enrollCode,
        installId: 'late-install',
        nodeTokenHash: sha256(hex(16)),
        hostname: 'late-host',
        os: 'linux',
        arch: 'x64',
      }),
    });
    expect(redeem.status).toBe(200);
  });

  it('rejects future installs after installer revocation without deleting an already enrolled node', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const row = await db.queryOne<{ id: string; encrypted_code: string }>(
      'SELECT id, encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1',
    );
    const enrollCode = decryptBotConfig(row!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode;
    const first = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId: 'inst-A', nodeTokenHash: sha256(hex(16)), hostname: 'h-a', os: 'linux', arch: 'x64' }),
    });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as { serverId: string };
    await db.execute('UPDATE controlled_node_enrollments_v2 SET revoked_at = $2 WHERE id = $1', [row!.id, Date.now()]);

    const second = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId: 'inst-B', nodeTokenHash: sha256(hex(16)), hostname: 'h-b', os: 'linux', arch: 'x64' }),
    });
    expect(second.status).toBe(401);
    const existing = await db.queryOne<{ id: string; revoked_at: string | null }>(
      'SELECT id, revoked_at FROM servers WHERE id = $1',
      [firstBody.serverId],
    );
    expect(existing).toEqual({ id: firstBody.serverId, revoked_at: null });
  });

  it('preserves legacy single-use and expiry semantics', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const row = await db.queryOne<{ encrypted_code: string }>('SELECT encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1');
    const enrollCode = decryptBotConfig(row!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode;
    await db.execute(
      'UPDATE controlled_node_enrollments_v2 SET reusable = FALSE, expires_at = $1',
      [Date.now() + 60_000],
    );
    const first = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId: 'legacy-A', nodeTokenHash: sha256(hex(16)), hostname: 'legacy-a', os: 'linux', arch: 'x64' }),
    });
    expect(first.status).toBe(200);
    const second = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId: 'legacy-B', nodeTokenHash: sha256(hex(16)), hostname: 'legacy-b', os: 'linux', arch: 'x64' }),
    });
    expect(second.status).toBe(409);

    await db.execute(
      `UPDATE controlled_node_enrollments_v2
          SET used_at = NULL, redeemed_server_id = NULL, install_id = NULL,
              node_token_hash = NULL, expires_at = $1
        WHERE code_hash = $2`,
      [Date.now() - 1, sha256(enrollCode)],
    );
    await db.execute('DELETE FROM controlled_node_enrollment_installs');
    const expired = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId: 'legacy-C', nodeTokenHash: sha256(hex(16)), hostname: 'legacy-c', os: 'linux', arch: 'x64' }),
    });
    expect(expired.status).toBe(401);
  });

  it('os/arch mismatch on a valid ticket returns the same generic 409 conflict', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const row = await db.queryOne<{ encrypted_code: string }>('SELECT encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1');
    const enrollCode = decryptBotConfig(row!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode;
    const r = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId: 'i1', nodeTokenHash: sha256(hex(8)), hostname: 'h', os: 'win', arch: 'x64' }),
    });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'redeem_failed' });
  });

  it('rejects v1 body (version !== 2) with 400', async () => {
    const app = buildApp();
    const r1 = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enrollToken: 'x', installId: 'i', nodeTokenHash: sha256(hex(8)), hostname: 'h', os: 'linux', arch: 'x64' }),
    });
    expect(r1.status).toBe(400);
    const r2 = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, enrollToken: 'x', installId: 'i', nodeTokenHash: sha256(hex(8)), hostname: 'h', os: 'linux', arch: 'x64' }),
    });
    expect(r2.status).toBe(400);
  });

  it('enforces both-null-or-both-present CHECK (cannot half-bind identity)', async () => {
    // Direct INSERT attempting to set install_id without node_token_hash must
    // be rejected by the table CHECK constraint (the route never produces
    // this state, but the database enforces it).
    await expect(
      db.execute(
        `INSERT INTO controlled_node_enrollments_v2
           (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
            encrypted_code, ticket_expires_at, expires_at, created_at, install_id)
         VALUES ($1, $2, $3, 'linux', 'x64', $4, 'enc', $5, $5, $5, 'partial-install')`,
        [sha256(hex(16)), sha256(hex(16)), 'u', sha256(hex(32)), Date.now()],
      ),
    ).rejects.toThrow();
  });

  it('rejects non-HTTPS origin in production (403)', async () => {
    process.env.NODE_ENV = 'production';
    process.env.SERVER_URL = 'http://insecure.example.com';
    const app = buildApp();
    const r = await app.request('/api/enroll/v2/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 2, enrollToken: 'x', installId: 'i', nodeTokenHash: sha256(hex(8)), hostname: 'h', os: 'linux', arch: 'x64' }),
    });
    expect(r.status).toBe(403);
  });
});

// ─────────────────────────── GET /v2/availability + retention ───────────────────────────

describe('GET /api/enroll/v2/availability + retention', () => {
  it('keeps verifier promises, cache, and diagnostics isolated per injected catalog', async () => {
    const first = createArtifactCatalog();
    const second = createArtifactCatalog();
    const firstApp = buildApp({ artifactCatalog: first });
    const secondApp = buildApp({ artifactCatalog: second });
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const headers = { authorization: `Bearer ${o.accountToken}`, [EXPECTED_USER_ID_HEADER]: userId };

    const [firstResponse, secondResponse] = await Promise.all([
      firstApp.request('/api/enroll/v2/availability', { headers }),
      secondApp.request('/api/enroll/v2/availability', { headers }),
    ]);
    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);
    await Promise.all([firstResponse.json(), secondResponse.json()]);
    expect(first.getDiagnostics()).toEqual({ fullHashCount: 2, activePinnedHandles: 0 });
    expect(second.getDiagnostics()).toEqual({ fullHashCount: 2, activePinnedHandles: 0 });
  });

  it('single-flights concurrent availability and avoids repeat hashes/descriptor writes', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const headers = { authorization: `Bearer ${o.accountToken}`, [EXPECTED_USER_ID_HEADER]: userId };
    const responses = await Promise.all(Array.from({ length: 20 }, () => (
      app.request('/api/enroll/v2/availability', { headers })
    )));
    expect(responses.every((response) => response.status === 200)).toBe(true);
    await Promise.all(responses.map((response) => response.json()));
    expect(artifactCatalog.getDiagnostics()).toEqual({ fullHashCount: 2, activePinnedHandles: 0 });
    const before = await db.queryOne<{ max_updated_at: number; count: number }>(
      `SELECT max(updated_at)::bigint AS max_updated_at, count(*)::int AS count
         FROM controlled_node_artifact_manifests`,
    );
    await (await app.request('/api/enroll/v2/availability', { headers })).json();
    const after = await db.queryOne<{ max_updated_at: number; count: number }>(
      `SELECT max(updated_at)::bigint AS max_updated_at, count(*)::int AS count
         FROM controlled_node_artifact_manifests`,
    );
    expect(after).toEqual(before);
    expect(artifactCatalog.getDiagnostics().fullHashCount).toBe(2);
  });

  it('covers one canonical macOS Universal 2 artifact redeeming on an Intel runtime', async () => {
    await rm(join(exeDir, 'imcodes-node-macos'), { recursive: true, force: true });
    await writeFile(join(exeDir, 'imcodes-node-macos'), FAKE_BINARY);
    await writeManifest('imcodes-node-macos', 'darwin', 'universal');
    artifactCatalog = createArtifactCatalog();

    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const headers = { authorization: `Bearer ${o.accountToken}`, [EXPECTED_USER_ID_HEADER]: userId };
    const available = await app.request('/api/enroll/v2/availability', { headers });
    const catalog = await available.json() as { available: string[]; artifacts: Array<{ os: string; arch: string }> };
    // Retired modern artifacts are omitted from GET /v2/availability while legacy ticket/download/redeem remains compatible.
    expect(catalog.artifacts).toEqual([]);
    expect(catalog.available).toEqual([]);

    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'mac', arch: 'universal' }),
    });
    expect(mint.status).toBe(200);
    const { ticket } = await mint.json() as { ticket: string };
    const bootstrap = await app.request(`/api/enroll/v2/bootstrap#ticket=${ticket}`);
    expect(bootstrap.status).toBe(200);
    expect(await bootstrap.text()).toContain(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH);
    const download = await app.request('/api/enroll/v2/download', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ticket }).toString(),
    });
    expect(download.status).toBe(200);
    const downloaded = Buffer.from(await download.arrayBuffer());
    expect(downloaded.subarray(0, FAKE_BINARY.length)).toEqual(FAKE_BINARY);
    const enrollment = decodeEnrollmentTrailer(downloaded);
    expect(enrollment).not.toBeNull();
    const redeem = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        enrollToken: enrollment!.enrollToken,
        installId: `install-${hex(8)}`,
        nodeTokenHash: sha256(`node-${hex(8)}`),
        hostname: 'mac-intel-proxy',
        os: 'mac',
        arch: 'x64',
      }),
    });
    expect(redeem.status).toBe(200);

    const armRedeem = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        enrollToken: enrollment!.enrollToken,
        installId: `install-${hex(8)}`,
        nodeTokenHash: sha256(`node-${hex(8)}`),
        hostname: 'mac-apple-silicon-proxy',
        os: 'mac',
        arch: 'arm64',
      }),
    });
    expect(armRedeem.status).toBe(200);
  });

  it('omits retired modern artifacts from /v2/availability while indexing verified catalog manifests in DB', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const r = await app.request('/api/enroll/v2/availability', {
      headers: { authorization: `Bearer ${o.accountToken}` },
    });
    expect(r.status).toBe(200);
    const body = await r.json() as { available: string[]; artifacts: Array<{ os: string; arch: string; sizeBytes: number; sha256: string }> };
    expect(body.available).toEqual([]);
    expect(body.artifacts).toEqual([]);
    const persisted = await db.queryOne<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM controlled_node_artifact_manifests',
    );
    expect(persisted?.count).toBe('2');
  });

  it('retention deletes expired rows; keeps live rows', async () => {
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);

    // 1 expired row (8 days past expiry → > 7-day retention window).
    const pastExpiry = Date.now() - 8 * 24 * 60 * 60 * 1000;
    await db.execute(
      `INSERT INTO controlled_node_enrollments_v2
         (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256, encrypted_code,
          ticket_expires_at, expires_at, created_at)
       VALUES ($1, $2, $3, 'linux', 'x64', $4, 'enc', $5, $5, $5)`,
      [sha256(hex(16)), sha256(hex(16)), userId, sha256(hex(32)), pastExpiry],
    );
    // 1 live row.
    await db.execute(
      `INSERT INTO controlled_node_enrollments_v2
         (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256, encrypted_code,
          ticket_expires_at, expires_at, created_at)
       VALUES ($1, $2, $3, 'linux', 'x64', $4, 'enc', $5, $5, $5)`,
      [sha256(hex(16)), sha256(hex(16)), userId, sha256(hex(32)), Date.now() + 60_000],
    );

    const result = await runEnrollmentRetention(db);
    expect(result.rows).toBeGreaterThanOrEqual(1);

    const live = await db.queryOne<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM controlled_node_enrollments_v2 WHERE owner_user_id = $1 AND expires_at > $2",
      [userId, Date.now()],
    );
    expect(live?.n).toBe('1');
  });

  it('retention keeps an active reusable installer after old ticket consumption and repeated redemption', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    const { decryptBotConfig } = await import('../src/security/crypto.js');
    const row = await db.queryOne<{ id: string; encrypted_code: string }>(
      'SELECT id, encrypted_code FROM controlled_node_enrollments_v2 LIMIT 1',
    );
    const enrollCode = decryptBotConfig(row!.encrypted_code, TEST_ENCRYPTION_KEY).enrollCode;
    for (const installId of ['keep-A', 'keep-B']) {
      const response = await app.request('/api/enroll/v2/redeem', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: 2, enrollToken: enrollCode, installId, nodeTokenHash: sha256(hex(16)), hostname: installId, os: 'linux', arch: 'x64' }),
      });
      expect(response.status).toBe(200);
    }
    await db.execute(
      `UPDATE controlled_node_enrollments_v2
          SET consumed_at = $2, ticket_expires_at = $2
        WHERE id = $1`,
      [row!.id, Date.now() - 8 * 24 * 60 * 60 * 1000],
    );

    await runEnrollmentRetention(db);
    const kept = await db.queryOne<{ reusable: boolean; installs: string }>(
      `SELECT enrollment.reusable,
              COUNT(install.id)::text AS installs
         FROM controlled_node_enrollments_v2 AS enrollment
         LEFT JOIN controlled_node_enrollment_installs AS install
           ON install.enrollment_id = enrollment.id
        WHERE enrollment.id = $1
        GROUP BY enrollment.reusable`,
      [row!.id],
    );
    expect(kept).toEqual({ reusable: true, installs: '2' });
  });

  it('retention releases an expired reservation without changing committed consumption', async () => {
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const enrollment = await db.queryOne<{ id: string }>(
      `INSERT INTO controlled_node_enrollments_v2
         (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256, encrypted_code,
          consumed_count, max_consumes, ticket_expires_at, expires_at, created_at)
       VALUES ($1, $2, $3, 'linux', 'x64', $4, 'enc', 1, 3, $5, $5, $6)
       RETURNING id`,
      [sha256(hex(16)), sha256(hex(16)), userId, sha256(hex(32)), Date.now() + 60_000, Date.now()],
    );
    await db.execute(
      `INSERT INTO controlled_node_download_attempts
         (ticket_id, owner_user_id, state, lease_expires_at, consumed_count_after, created_at, updated_at)
       VALUES ($1, $2, 'reserved', $3, 0, $4, $4)`,
      [enrollment!.id, userId, Date.now() - 1, Date.now() - 10_000],
    );

    const result = await runEnrollmentRetention(db);
    expect(result.attempts).toBe(1);
    const attempt = await db.queryOne<{ state: string }>(
      'SELECT state FROM controlled_node_download_attempts WHERE ticket_id = $1',
      [enrollment!.id],
    );
    expect(attempt?.state).toBe('released');
    const parent = await db.queryOne<{ consumed_count: number }>(
      'SELECT consumed_count FROM controlled_node_enrollments_v2 WHERE id = $1',
      [enrollment!.id],
    );
    expect(parent?.consumed_count).toBe(1);
  });
});


// ─────────────────────────── GET /v2/node-artifact ───────────────────────────

describe('GET /api/enroll/v2/node-artifact (controlled-node self-upgrade)', () => {
  /**
   * A revoked credential must be indistinguishable from an unknown one.
   *
   * This route authenticates independently of the central daemon-token
   * resolver, because it is one of the two HTTP calls a controlled node
   * legitimately makes (`src/node/self-upgrade.ts`). It used to answer a
   * revoked credential with 403 `revoked`, which confirmed to whoever held it
   * that the credential had once been real, and contradicted the policy the
   * central resolver enforces everywhere else.
   */
  it('answers a revoked credential exactly as it answers an unknown one', async () => {
    const app = buildApp();
    await writeFile(join(exeDir, 'imcodes-node-linux'), FAKE_BINARY);
    await writeManifest('imcodes-node-linux', 'linux', 'x64', FAKE_BINARY);
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);

    const token = hex(16);
    const serverId = hex(8);
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, os, arch, node_id)
       VALUES ($1, $2, 'controlled-linux', $3, 'online', $4, $5, TRUE, 'linux', 'x64', $6)`,
      [serverId, userId, sha256(token), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );
    const path = `/api/enroll/v2/node-artifact?serverId=${serverId}&os=linux&arch=x64`;
    const headers = { authorization: `Bearer ${token}`, 'X-Server-Id': serverId };

    // Live: the upgrade path a controlled node depends on must keep working.
    // The body MUST be consumed. This route streams from an open FileHandle that
    // production closes only at EOF, on error, or on cancel
    // (`server/src/routes/enroll.ts` bare-stream close path). Asserting only the
    // status leaves the descriptor pinned until GC finalizes it, which Node now
    // raises as ERR_INVALID_STATE — an unhandled error that fails the run while
    // every assertion still reports as passing.
    const live = await app.request(path, { headers });
    expect(live.status).toBe(200);
    expect(Buffer.from(await live.arrayBuffer()).equals(FAKE_BINARY)).toBe(true);

    await db.execute('UPDATE servers SET revoked_at = $1 WHERE id = $2', [Date.now(), serverId]);

    const revoked = await app.request(path, { headers });
    const unknown = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${hex(8)}&os=linux&arch=x64`,
      { headers: { authorization: `Bearer ${hex(16)}`, 'X-Server-Id': hex(8) } },
    );
    expect(revoked.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await revoked.text()).toBe(await unknown.text());
  });

  it('serves the components a Mac asks for even when it enrolled as the other architecture', async () => {
    // The exact failure this was written for. The macOS controlled-node
    // executable is universal, so the arch recorded at enrollment is
    // `process.arch` of whichever slice ran the installer -- under Rosetta
    // that is `x64` on an Apple Silicon Mac, and nothing ever corrects it.
    //
    // Gating the component download on that value barred an M3 machine from
    // the only components it can run, permanently, on the basis of something
    // that is not a property of the machine: it is a property of how the
    // installer happened to launch months earlier. The node knows its own CPU
    // when it asks, and the set it receives names its architecture and is
    // refused by the node's own verification if it does not match.
    const app = buildApp();
    await rm(join(exeDir, 'imcodes-node-macos'), { recursive: true, force: true });
    await writeFile(join(exeDir, 'imcodes-node-macos'), FAKE_BINARY);
    await writeManifest('imcodes-node-macos', 'darwin', 'universal', FAKE_BINARY);
    const release = await writeMacosRemoteDesktopRelease('arm64');
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const token = hex(16);
    const serverId = hex(8);
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, os, arch, node_id)
       VALUES ($1, $2, 'apple-silicon-enrolled-under-rosetta', $3, 'online', $4, $5, TRUE, 'mac', 'x64', $6)`,
      [serverId, userId, sha256(token), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );
    const response = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${serverId}&os=mac&arch=arm64`
      + `&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_MACOS_COMPONENT_SET}`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          'X-Server-Id': serverId,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '2',
        },
      },
    );
    expect(response.status).toBe(200);
    const archive = Buffer.from(await response.arrayBuffer());
    expect(response.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.FILENAME))
      .toBe(remoteDesktopMacosComponentSetFilename('arm64'));
    // And it is the arm64 set, not a differently-named copy of something else.
    const decoded = decodeRemoteDesktopMacosComponentSetPrefix(
      archive.subarray(0, REMOTE_DESKTOP_MACOS_COMPONENT_SET_PREFIX_BYTES),
    );
    expect(decoded).not.toBeNull();
    expect(archive.subarray(
      REMOTE_DESKTOP_MACOS_COMPONENT_SET_PREFIX_BYTES,
      REMOTE_DESKTOP_MACOS_COMPONENT_SET_PREFIX_BYTES + decoded!.manifestSize,
    )).toEqual(release.manifestBytes);
  });

  it('streams one exact authenticated macOS component set and rejects revocation, cross-arch, and mixed releases', async () => {
    const app = buildApp();
    await rm(join(exeDir, 'imcodes-node-macos'), { recursive: true, force: true });
    await writeFile(join(exeDir, 'imcodes-node-macos'), FAKE_BINARY);
    await writeManifest('imcodes-node-macos', 'darwin', 'universal', FAKE_BINARY);
    const release = await writeMacosRemoteDesktopRelease('arm64');
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const token = hex(16);
    const serverId = hex(8);
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, os, arch, node_id)
       VALUES ($1, $2, 'controlled-mac-arm', $3, 'online', $4, $5, TRUE, 'mac', 'arm64', $6)`,
      [serverId, userId, sha256(token), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );
    const headers = {
      authorization: `Bearer ${token}`,
      'X-Server-Id': serverId,
      [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '2',
    };
    const requestPath = (arch: 'arm64' | 'x64') => (
      `/api/enroll/v2/node-artifact?serverId=${serverId}&os=mac&arch=${arch}`
      + `&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_MACOS_COMPONENT_SET}`
    );

    const response = await app.request(requestPath('arm64'), { headers });
    expect(response.status).toBe(200);
    const archive = Buffer.from(await response.arrayBuffer());
    expect(response.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.FILENAME))
      .toBe(remoteDesktopMacosComponentSetFilename('arm64'));
    expect(response.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION))
      .toBe('2026.7.1234-dev.5');
    expect(response.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SIZE_BYTES))
      .toBe(String(archive.length));
    expect(response.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256))
      .toBe(sha256(archive));

    const decoded = decodeRemoteDesktopMacosComponentSetPrefix(
      archive.subarray(0, REMOTE_DESKTOP_MACOS_COMPONENT_SET_PREFIX_BYTES),
    );
    expect(decoded).not.toBeNull();
    let offset = REMOTE_DESKTOP_MACOS_COMPONENT_SET_PREFIX_BYTES;
    expect(archive.subarray(offset, offset + decoded!.manifestSize)).toEqual(release.manifestBytes);
    offset += decoded!.manifestSize;
    for (const kind of REMOTE_DESKTOP_MACOS_COMPONENT_ORDER) {
      const component = release.components[kind];
      expect(archive.subarray(offset, offset + component.length)).toEqual(component);
      offset += component.length;
    }
    expect(offset).toBe(archive.length);

    // Asking for the architecture this release did not build is answered
    // "not built", not "forbidden". The enrolled arch is NOT consulted -- see
    // the Rosetta case below for why it cannot be.
    const crossArch = await app.request(requestPath('x64'), { headers });
    expect(crossArch.status).toBe(503);
    expect(await crossArch.json()).toMatchObject({ error: 'remote_desktop_worker_not_built' });

    await db.execute('UPDATE servers SET revoked_at = $1 WHERE id = $2', [Date.now(), serverId]);
    const revoked = await app.request(requestPath('arm64'), { headers });
    const unknownId = hex(8);
    const unknown = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${unknownId}&os=mac&arch=arm64`
        + `&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_MACOS_COMPONENT_SET}`,
      {
        headers: {
          authorization: `Bearer ${hex(16)}`,
          'X-Server-Id': unknownId,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '2',
        },
      },
    );
    expect(revoked.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await revoked.text()).toBe(await unknown.text());

    await db.execute('UPDATE servers SET revoked_at = NULL WHERE id = $1', [serverId]);
    await writeMacosRemoteDesktopRelease('arm64', '2026.7.1234-dev.6');
    const mixedVersion = await app.request(requestPath('arm64'), { headers });
    expect(mixedVersion.status).toBe(200);
    expect(mixedVersion.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION))
      .toBe('2026.7.1234-dev.6');
    // Consume the body so the pinned component handles are released in the
    // same way a real stale daemon download releases them.
    expect((await mixedVersion.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it('fails closed for missing, extra, duplicate-name, or hash-mismatched macOS component sets', async () => {
    const app = buildApp();
    await rm(join(exeDir, 'imcodes-node-macos'), { recursive: true, force: true });
    await writeFile(join(exeDir, 'imcodes-node-macos'), FAKE_BINARY);
    await writeManifest('imcodes-node-macos', 'darwin', 'universal', FAKE_BINARY);
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const token = hex(16);
    const serverId = hex(8);
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, os, arch, node_id)
       VALUES ($1, $2, 'controlled-mac-arm', $3, 'online', $4, $5, TRUE, 'mac', 'arm64', $6)`,
      [serverId, userId, sha256(token), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );
    const path = `/api/enroll/v2/node-artifact?serverId=${serverId}&os=mac&arch=arm64`
      + `&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_MACOS_COMPONENT_SET}`;
    const headers = {
      authorization: `Bearer ${token}`,
      [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '2',
    };

    await writeMacosRemoteDesktopRelease('arm64');
    await rm(
      join(exeDir, 'remote-desktop-worker', 'darwin-arm64', REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME),
    );
    const missing = await app.request(path, { headers });
    expect(missing.status).toBe(503);
    await missing.arrayBuffer();

    await writeMacosRemoteDesktopRelease('arm64');
    await rm(
      join(exeDir, 'remote-desktop-worker', 'darwin-arm64', REMOTE_DESKTOP_MACOS_VIRTUAL_DISPLAY_HELPER_FILENAME),
    );
    const missingFourthComponent = await app.request(path, { headers });
    expect(missingFourthComponent.status).toBe(503);
    await missingFourthComponent.arrayBuffer();

    await writeMacosRemoteDesktopRelease('arm64');
    await writeFile(
      join(exeDir, 'remote-desktop-worker', 'darwin-arm64', 'unexpected-component'),
      Buffer.from('not-in-the-canonical-set'),
    );
    const extra = await app.request(path, { headers });
    expect(extra.status).toBe(503);
    await extra.arrayBuffer();
    await rm(join(exeDir, 'remote-desktop-worker', 'darwin-arm64', 'unexpected-component'));

    const duplicateRelease = await writeMacosRemoteDesktopRelease('arm64');
    const duplicateManifest = JSON.parse(duplicateRelease.manifestBytes.toString('utf8')) as {
      components: Record<MacosComponentKind, { fileName: string }>;
    };
    duplicateManifest.components.virtualDisplayHelper.fileName =
      duplicateManifest.components.disclosure.fileName;
    await writeFile(
      join(exeDir, 'remote-desktop-worker', 'darwin-arm64', REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME),
      JSON.stringify(duplicateManifest),
    );
    const duplicate = await app.request(path, { headers });
    expect(duplicate.status).toBe(503);
    await duplicate.arrayBuffer();

    await writeMacosRemoteDesktopRelease('arm64');
    await writeFile(
      join(exeDir, 'remote-desktop-worker', 'darwin-arm64', REMOTE_DESKTOP_MACOS_WORKER_FILENAME),
      Buffer.from('tampered-worker'),
    );
    const mismatched = await app.request(path, { headers });
    expect(mismatched.status).toBe(503);
    await mismatched.arrayBuffer();
  });

  it('gzip-encodes self-upgrade bytes on demand while retaining decoded size and digest metadata', async () => {
    const app = buildApp();
    await writeFile(join(exeDir, 'imcodes-node-linux'), COMPRESSIBLE_FAKE_BINARY);
    await writeManifest('imcodes-node-linux', 'linux', 'x64', COMPRESSIBLE_FAKE_BINARY);
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const token = hex(16);
    const serverId = hex(8);
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, os, arch, node_id)
       VALUES ($1, $2, 'controlled-linux', $3, 'online', $4, $5, TRUE, 'linux', 'x64', $6)`,
      [serverId, userId, sha256(token), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );

    const response = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=linux&arch=x64`, {
      headers: {
        authorization: `Bearer ${token}`,
        [ACCEPT_ENCODING_HEADER]: CONTROLLED_NODE_ARTIFACT_COMPRESSION_ENCODING,
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get(CONTENT_ENCODING_HEADER)).toBe(CONTROLLED_NODE_ARTIFACT_COMPRESSION_ENCODING);
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('vary')).toContain(ACCEPT_ENCODING_HEADER);
    expect(response.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SIZE_BYTES)).toBe(String(COMPRESSIBLE_FAKE_BINARY.length));
    expect(response.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(sha256(COMPRESSIBLE_FAKE_BINARY));
    expect(gunzipSync(Buffer.from(await response.arrayBuffer()))).toEqual(COMPRESSIBLE_FAKE_BINARY);
  });

  describe('the Windows panel window host sidecar (aidesk-local-ui)', () => {
    const hostDir = () => join(exeDir, 'aidesk-local-ui', 'win32-x64');
    const hostFiles = {
      exe: Buffer.from('MZ-fake-aidesk-local-ui'),
      manifest: Buffer.from('{"schemaVersion":1}'),
      notices: Buffer.from('WebView2 licence text'),
    };
    async function controlledWindowsNode(role: string = NODE_ROLE.CONTROLLED, os = 'win', arch = 'x64') {
      const userId = `u_${hex(4)}`;
      await createUser(db, userId);
      const token = hex(16);
      const serverId = hex(8);
      await db.execute(
        `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, os, arch, node_id)
         VALUES ($1, $2, 'host-node', $3, 'online', $4, $5, TRUE, $6, $7, $8)`,
        // a controlled node carries a node id; any other role must not (a table constraint)
        [serverId, userId, sha256(token), Date.now(), role, os, arch, role === NODE_ROLE.CONTROLLED ? generateControlledNodeId() : null],
      );
      return { serverId, token };
    }
    const fetchAsset = (app: ReturnType<typeof buildApp>, node: { serverId: string; token: string }, asset: string, os = 'win', arch = 'x64') =>
      app.request(`/api/enroll/v2/node-artifact?serverId=${node.serverId}&os=${os}&arch=${arch}&asset=${asset}`, { headers: { authorization: `Bearer ${node.token}` } });
    async function publish() {
      await mkdir(hostDir(), { recursive: true });
      await writeFile(join(hostDir(), 'aidesk-local-ui.exe'), hostFiles.exe);
      await writeFile(join(hostDir(), 'aidesk-local-ui.manifest.json'), hostFiles.manifest);
      await writeFile(join(hostDir(), 'THIRD-PARTY-NOTICES.txt'), hostFiles.notices);
    }

    it('answers 404 (not published: the node skips) until the sidecar exists, then serves exactly the three fixed files with their hashes', async () => {
      const app = buildApp();
      const node = await controlledWindowsNode();
      for (const asset of ['aidesk-local-ui', 'aidesk-local-ui-manifest', 'aidesk-local-ui-notices']) {
        const missing = await fetchAsset(app, node, asset);
        expect(missing.status, asset).toBe(404);
        expect(await missing.json()).toEqual({ error: 'aidesk_local_ui_not_published' });
      }
      await publish();
      const expected: Array<[string, Buffer, string]> = [
        ['aidesk-local-ui', hostFiles.exe, 'aidesk-local-ui.exe'],
        ['aidesk-local-ui-manifest', hostFiles.manifest, 'aidesk-local-ui.manifest.json'],
        ['aidesk-local-ui-notices', hostFiles.notices, 'THIRD-PARTY-NOTICES.txt'],
      ];
      for (const [asset, bytes, filename] of expected) {
        const response = await fetchAsset(app, node, asset);
        expect(response.status, asset).toBe(200);
        expect(response.headers.get('x-imcodes-node-artifact-filename')).toBe(filename);
        expect(response.headers.get('x-imcodes-node-artifact-sha256')).toBe(sha256(bytes));
        expect(response.headers.get('x-imcodes-node-artifact-size-bytes')).toBe(String(bytes.length));
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
      }
    });

    it('is for controlled nodes only, for Windows x64 only, and only with the node\'s own token; unknown assets and path-like names are refused', async () => {
      const app = buildApp();
      await publish();
      const controlled = await controlledWindowsNode();
      const full = await controlledWindowsNode(NODE_ROLE.FULL);
      expect((await fetchAsset(app, full, 'aidesk-local-ui')).status).toBe(403);
      expect((await fetchAsset(app, { ...controlled, token: 'wrong-token' }, 'aidesk-local-ui')).status).toBe(401);
      const linux = await controlledWindowsNode(NODE_ROLE.CONTROLLED, 'linux', 'x64');
      expect((await fetchAsset(app, linux, 'aidesk-local-ui', 'linux', 'x64')).status).toBe(404);
      const arm = await controlledWindowsNode(NODE_ROLE.CONTROLLED, 'win', 'arm64');
      // Windows arm64 is not an artifact target at all (the route's own pair check answers first)
      expect((await fetchAsset(app, arm, 'aidesk-local-ui', 'win', 'arm64')).status).toBe(400);
      for (const asset of ['aidesk-local-ui-evil', '../aidesk-local-ui', 'aidesk-local-ui/../../etc/passwd', 'aidesk-local-ui-file']) {
        expect((await fetchAsset(app, controlled, encodeURIComponent(asset))).status, asset).toBe(400);
      }
    });

    it('never serves a link or an oversize file in the sidecar directory', async () => {
      const app = buildApp();
      const node = await controlledWindowsNode();
      await mkdir(hostDir(), { recursive: true });
      await writeFile(join(hostDir(), 'real.bin'), hostFiles.exe);
      await symlink(join(hostDir(), 'real.bin'), join(hostDir(), 'aidesk-local-ui.exe'));
      expect((await fetchAsset(app, node, 'aidesk-local-ui')).status).toBe(404);
      await writeFile(join(hostDir(), 'THIRD-PARTY-NOTICES.txt'), Buffer.alloc(300 * 1024, 65));
      expect((await fetchAsset(app, node, 'aidesk-local-ui-notices')).status).toBe(404);
      await writeFile(join(hostDir(), 'aidesk-local-ui.manifest.json'), Buffer.alloc(0));
      expect((await fetchAsset(app, node, 'aidesk-local-ui-manifest')).status).toBe(404);
    });
  });

  it('streams the bare pinned artifact to an authenticated controlled node', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const token = hex(16);
    const serverId = hex(8);
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, os, arch, node_id)
       VALUES ($1, $2, 'controlled-win', $3, 'online', $4, $5, TRUE, 'win', 'x64', $6)`,
      [serverId, userId, sha256(token), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );

    const missingWorkerResponse = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(missingWorkerResponse.status).toBe(503);
    expect(await missingWorkerResponse.json()).toMatchObject({ error: 'remote_desktop_worker_not_built' });

    await writeRemoteDesktopRelease('0.1.2');
    const mismatchedWorkerResponse = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(mismatchedWorkerResponse.status).toBe(503);
    expect(await mismatchedWorkerResponse.json()).toEqual({ error: 'windows_release_version_mismatch' });

    const { workerBytes, virtualDisplayBytes, workerManifest, workerManifestBytes } = await writeRemoteDesktopRelease(
      '2026.7.1234-dev.5',
    );
    const response = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-imcodes-node-artifact-sha256')).toBe(sha256(FAKE_WINDOWS_SIGNED_PE));
    expect(response.headers.get('x-imcodes-node-artifact-version')).toBe('2026.7.1234-dev.5');
    expect(response.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.AUTHENTICODE_SIGNER_SHA256))
      .toBe('c'.repeat(64));
    expect(Buffer.from(await response.arrayBuffer())).toEqual(FAKE_WINDOWS_SIGNED_PE);

    const helperBytes = Buffer.from('FAKE_OPEN_COMPUTER_USE_HELPER');
    await mkdir(join(exeDir, 'computer-use-helper', 'win32-x64'), { recursive: true });
    await writeFile(join(exeDir, 'computer-use-helper', 'win32-x64', 'open-computer-use.exe'), helperBytes);
    const helperResponse = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64&asset=computer-use-helper`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(helperResponse.status).toBe(200);
    expect(helperResponse.headers.get('x-imcodes-node-artifact-filename')).toBe('open-computer-use.exe');
    expect(helperResponse.headers.get('x-imcodes-node-artifact-sha256')).toBe(sha256(helperBytes));
    expect(Buffer.from(await helperResponse.arrayBuffer())).toEqual(helperBytes);

    const workerResponse = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64&asset=remote-desktop-worker`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(workerResponse.status).toBe(200);
    expect(workerResponse.headers.get('x-imcodes-node-artifact-filename')).toBe(REMOTE_DESKTOP_WORKER_FILENAME);
    expect(workerResponse.headers.get('x-imcodes-node-artifact-sha256')).toBe(sha256(workerBytes));
    expect(Buffer.from(await workerResponse.arrayBuffer())).toEqual(workerBytes);
    const workerManifestResponse = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64&asset=remote-desktop-worker-manifest`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(workerManifestResponse.status).toBe(200);
    expect(workerManifestResponse.headers.get('x-imcodes-node-artifact-filename')).toBe(`${REMOTE_DESKTOP_WORKER_FILENAME}${REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}`);
    const legacyManifestBytes = Buffer.from(await workerManifestResponse.arrayBuffer());
    expect(JSON.parse(legacyManifestBytes.toString('utf8'))).toEqual({
      ...workerManifest,
      protocolVersion: REMOTE_DESKTOP_LEGACY_UPGRADE_PROTOCOL_VERSION,
    });
    expect(workerManifestResponse.headers.get('x-imcodes-node-artifact-sha256'))
      .toBe(sha256(legacyManifestBytes));

    const currentWorkerManifestResponse = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64&asset=remote-desktop-worker-manifest`, {
      headers: {
        authorization: `Bearer ${token}`,
        [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '2',
      },
    });
    expect(currentWorkerManifestResponse.status).toBe(200);
    expect(currentWorkerManifestResponse.headers.get('vary'))
      .toBe(CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION);
    expect(Buffer.from(await currentWorkerManifestResponse.arrayBuffer())).toEqual(workerManifestBytes);
    const duplicatedCurrentProtocolResponse = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64&asset=remote-desktop-worker-manifest`, {
      headers: {
        authorization: `Bearer ${token}`,
        [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '2, 2',
      },
    });
    expect(duplicatedCurrentProtocolResponse.status).toBe(200);
    expect(Buffer.from(await duplicatedCurrentProtocolResponse.arrayBuffer())).toEqual(workerManifestBytes);
    const unsupportedWorkerManifestResponse = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64&asset=remote-desktop-worker-manifest`, {
      headers: {
        authorization: `Bearer ${token}`,
        [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '99',
      },
    });
    expect(unsupportedWorkerManifestResponse.status).toBe(409);
    const virtualDisplayResponse = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64&asset=remote-desktop-virtual-display`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(virtualDisplayResponse.status).toBe(200);
    expect(virtualDisplayResponse.headers.get('x-imcodes-node-artifact-filename')).toBe('imcodes-virtual-display.zip');
    expect(Buffer.from(await virtualDisplayResponse.arrayBuffer())).toEqual(virtualDisplayBytes);

    const macToken = hex(16);
    const macServerId = hex(8);
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, os, arch, node_id)
       VALUES ($1, $2, 'controlled-mac-arm', $3, 'online', $4, $5, TRUE, 'mac', 'arm64', $6)`,
      [macServerId, userId, sha256(macToken), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );
    const macArchiveBytes = Buffer.from('SIGNED_OPEN_COMPUTER_USE_APP_ARCHIVE');
    await mkdir(join(exeDir, 'computer-use-helper', 'darwin-universal'), { recursive: true });
    await writeFile(
      join(exeDir, 'computer-use-helper', 'darwin-universal', 'open-computer-use.app.zip'),
      macArchiveBytes,
    );
    const macHelperResponse = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${macServerId}&os=mac&arch=universal&asset=computer-use-helper`,
      { headers: { authorization: `Bearer ${macToken}` } },
    );
    expect(macHelperResponse.status).toBe(200);
    expect(macHelperResponse.headers.get('x-imcodes-node-artifact-filename')).toBe('open-computer-use.app.zip');
    expect(macHelperResponse.headers.get('x-imcodes-node-artifact-sha256')).toBe(sha256(macArchiveBytes));
    expect(Buffer.from(await macHelperResponse.arrayBuffer())).toEqual(macArchiveBytes);

    const legacyMacHelperResponse = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${macServerId}&os=mac&arch=arm64&asset=computer-use-helper`,
      { headers: { authorization: `Bearer ${macToken}` } },
    );
    expect(legacyMacHelperResponse.status).toBe(200);
    expect(Buffer.from(await legacyMacHelperResponse.arrayBuffer())).toEqual(macArchiveBytes);
  });

  it('admits full daemon tokens for the remote-desktop bundle and the runtime that hosts it', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const full = await owner(userId);
    // The runtime carries the elevated remote-desktop helper, which cannot be
    // executed out of the daemon's user-writable npm directory.
    const fullResponse = await app.request(`/api/enroll/v2/node-artifact?serverId=${full.serverId}&os=win&arch=x64`, {
      headers: { authorization: `Bearer ${full.token}` },
    });
    expect(fullResponse.status).not.toBe(403);

    // The worker bundle is the one artifact family a normal daemon may fetch:
    // on Windows it serves remote control with the same native worker. Only the
    // role gate is asserted here — whether the artifact is built on this host is
    // a separate concern, so anything but `forbidden` proves the gate opened.
    const workerResponse = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${full.serverId}&os=win&arch=x64&asset=remote-desktop-worker`,
      { headers: { authorization: `Bearer ${full.token}` } },
    );
    expect(workerResponse.status).not.toBe(403);

    const token = hex(16);
    const serverId = hex(8);
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, os, arch, node_id)
       VALUES ($1, $2, 'controlled-linux', $3, 'online', $4, $5, TRUE, 'linux', 'x64', $6)`,
      [serverId, userId, sha256(token), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );
    const mismatch = await app.request(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(mismatch.status).toBe(403);
  });
});

describe('controlled-node Desk scope at enrollment', () => {
  it('mints a link with no group and REDEEMS it, end to end', async () => {
    // The gap that shipped: the mint stopped requiring a group, but the redeem
    // transaction still denied any ticket without one, so every freshly minted
    // link answered 401 on the machine. The old tests checked that minting
    // returned 200 and stored a NULL group -- neither of them ever redeemed,
    // which is the half where the install actually happens.
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, os: 'linux', arch: 'x64' }),
    });
    expect(mint.status).toBe(200);
    const { ticket } = await mint.json() as { ticket: string };

    const download = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(download.status).toBe(200);
    const trailer = decodeEnrollmentTrailer(Buffer.from(await download.arrayBuffer()));

    const redeem = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        enrollToken: trailer!.enrollToken,
        installId: `inst-${hex(4)}`,
        nodeTokenHash: sha256(hex(16)),
        hostname: 'no-group-host',
        os: 'linux',
        arch: 'x64',
      }),
    });
    expect(redeem.status, 'a link with no group must still install').toBe(200);

    // And the machine it created belongs to its owner and to no group, which is
    // the narrowest reachable state rather than a gap.
    const created = await db.queryOne<{ user_id: string; team_id: string | null }>(
      'SELECT user_id, team_id FROM servers WHERE user_id = $1 AND node_role = $2',
      [userId, NODE_ROLE.CONTROLLED],
    );
    expect(created).toEqual({ user_id: userId, team_id: null });
  });

  it('names the OWNER in the installer trailer, bounded and degrading safely', async () => {
    // The consent screen says whose account this machine is joining. The
    // nickname, never the username: someone deciding whether to trust an
    // install recognises a person, not a login handle. It used to carry a group
    // name, which described neither the person nor what the install does.
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    await db.execute('UPDATE users SET display_name = $2 WHERE id = $1', [userId, '老孙']);

    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, os: 'linux', arch: 'x64' }),
    });
    expect(mint.status).toBe(200);
    const { ticket } = await mint.json() as { ticket: string };
    const download = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(download.status).toBe(200);
    const trailer = decodeEnrollmentTrailer(Buffer.from(await download.arrayBuffer()));
    expect(trailer).toMatchObject({ ownerName: '老孙' });

    // A very long name is truncated rather than overflowing the bounded trailer
    // body, which would otherwise fail the whole download.
    await db.execute('UPDATE users SET display_name = $2 WHERE id = $1', [userId, 'D'.repeat(400)]);
    const longMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, os: 'linux', arch: 'x64' }),
    });
    expect(longMint.status).toBe(200);
    const longDownload = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${(await longMint.json() as { ticket: string }).ticket}` },
    });
    expect(longDownload.status).toBe(200);
    const longTrailer = decodeEnrollmentTrailer(Buffer.from(await longDownload.arrayBuffer()));
    expect(longTrailer?.ownerName?.length).toBe(64);
    // Whatever happens to the name, the credential fields still arrive intact.
    expect(longTrailer?.serverUrl).toBeTruthy();
    expect(longTrailer?.enrollToken).toBeTruthy();
  });

  it('accepts a group id from an older client and stores none', async () => {
    // Nothing sends this any more. The body schema is strict, so rejecting it
    // would 400 every browser still running the previous bundle -- the server
    // ships before the tab is reloaded, and that ordering is how the last
    // install outage happened. Accepted, and then ignored: a machine belongs to
    // whoever installs it.
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST', headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64' }),
    });
    expect(mint.status).toBe(200);
    expect(await db.queryOne<{ desk_team_id: string | null }>(
      `SELECT desk_team_id FROM controlled_node_enrollments_v2
        WHERE owner_user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [userId],
    )).toEqual({ desk_team_id: null });
  });

});

// Shared real-PG harness, but compat publication is scoped to these tests so
// legacy catalog rows/availability tests retain their original fixtures.
async function writeCompatRelease(): Promise<Buffer> {
  const pin = CONTROLLED_NODE_ABI_PROFILES.GLIBC217;
  const bytes = Buffer.from('IMCODES_TEST_COMPAT_ARTIFACT');
  await writeFile(join(exeDir, pin.fileName), bytes);
  await writeFile(join(exeDir, `${pin.fileName}.manifest.json`), JSON.stringify({ schemaVersion: 1,
    artifact: { fileName: pin.fileName, os: 'linux', arch: 'x64', abiProfile: pin.id, size: bytes.length, sha256: sha256(bytes) },
    build: { commit: 'a'.repeat(40), version: '2026.7.1234-dev.5' },
    toolchain: { nodeProvider: pin.provider, nodeVersion: pin.nodeVersion, nodeArchive: pin.nodeArchive,
      nodeArchiveSha256: pin.nodeArchiveSha256, nodeBinarySha256: pin.nodeBinarySha256, seaBlobSha256: 'c'.repeat(64) },
  }));
  return bytes;
}
async function abiTicketFixture(delivery: string, abiProfile: string = CONTROLLED_NODE_ABI_MODERN) {
  const bytes = await writeCompatRelease();
  const userId = `u_${hex(4)}`;
  await createUser(db, userId);
  const auth = await owner(userId);
  const app = buildApp();
  const mint = () => app.request('/api/enroll/v2/ticket', { method: 'POST', headers: ticketHeaders(userId, auth),
    body: JSON.stringify({ version: 2, os: 'linux', arch: 'x64', delivery, ...(abiProfile ? { abiProfile } : {}) }) });
  const response = await mint(); expect(response.status).toBe(200);
  const ticket = await response.json() as { ticket: string; ticketId: string; abiProfile?: string };
  return { app, bytes, ticket, userId, auth, mint };
}
describe('ABI enrollment, download and old-peer fences (real PostgreSQL)', () => {
  it('binds an explicit browser package to compat and refuses modern before spending a consume slot', async () => {
    const { app, ticket, bytes } = await abiTicketFixture(CONTROLLED_NODE_TICKET_DELIVERY.BROWSER, CONTROLLED_NODE_ABI_GLIBC217);
    expect(ticket.abiProfile).toBe(CONTROLLED_NODE_ABI_GLIBC217);
    const old = await app.request(`/api/enroll/v2/download`, { headers: { authorization: `Bearer ${ticket.ticket}` } });
    expect(old.status).toBe(409);
    expect(await db.queryOne('SELECT consumed_count FROM controlled_node_enrollments_v2 WHERE id=$1', [ticket.ticketId])).toEqual({ consumed_count: 0 });
    const correct = await app.request(`/api/enroll/v2/download?${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_GLIBC217}`, { headers: { authorization: `Bearer ${ticket.ticket}` } });
    expect(correct.status).toBe(200);
    expect(correct.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.ABI_PROFILE)).toBe(CONTROLLED_NODE_ABI_GLIBC217);
    const downloaded = Buffer.from(await correct.arrayBuffer());
    expect(downloaded.subarray(0, bytes.length)).toEqual(bytes);
    expect(decodeEnrollmentTrailer(downloaded)).toMatchObject({ abiProfile: CONTROLLED_NODE_ABI_GLIBC217 });
  });
  it('auto-detected install tickets authorize verified variants, keep credential identity immutable and fence upgrades', async () => {
    const { app, ticket } = await abiTicketFixture(CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND, CONTROLLED_NODE_ABI_MODERN);
    const binding = await db.queryOne<{ abi_profile: string; abi_variants: Record<string, string> }>('SELECT abi_profile, abi_variants FROM controlled_node_enrollments_v2 WHERE id=$1', [ticket.ticketId]);
    expect(binding?.abi_profile).toBe(CONTROLLED_NODE_ABI_MODERN);
    expect(binding?.abi_variants[CONTROLLED_NODE_ABI_GLIBC217]).toBe(sha256(Buffer.from('IMCODES_TEST_COMPAT_ARTIFACT')));
    const download = await app.request('/api/enroll/v2/download', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: ticket.ticket, abiProfile: CONTROLLED_NODE_ABI_GLIBC217 }) });
    expect(download.status).toBe(200);
    const blob = decodeEnrollmentTrailer(Buffer.from(await download.arrayBuffer()))!;
    const token = hex(32);
    const payload = { version: 2, installId: `abi-${hex(8)}`, nodeTokenHash: sha256(token), hostname: 'abi-test', os: 'linux', arch: 'x64', enrollToken: blob.enrollToken, abiProfile: CONTROLLED_NODE_ABI_GLIBC217 };
    const redeem = (body: unknown) => app.request('/api/enroll/v2/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const first = await redeem(payload); expect(first.status).toBe(200);
    const identity = await first.json() as { serverId: string; abiProfile: string };
    expect(identity.abiProfile).toBe(CONTROLLED_NODE_ABI_GLIBC217);
    expect((await redeem(payload)).status).toBe(200);
    expect((await redeem({ ...payload, abiProfile: CONTROLLED_NODE_ABI_MODERN })).status).toBe(409);
    expect(await db.queryOne('SELECT abi_profile FROM servers WHERE id=$1', [identity.serverId])).toEqual({ abi_profile: CONTROLLED_NODE_ABI_GLIBC217 });
    const headers = { authorization: `Bearer ${token}`, 'X-Server-Id': identity.serverId };
    const path = `/api/enroll/v2/node-artifact?serverId=${identity.serverId}&os=linux&arch=x64`;
    expect((await app.request(path, { headers })).status).toBe(409);
    expect((await app.request(`${path}&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=unknown`, { headers })).status).toBe(400);
    const correct = await app.request(`${path}&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_GLIBC217}`, { headers });
    expect(correct.status).toBe(200);
    expect(correct.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.ABI_PROFILE)).toBe(CONTROLLED_NODE_ABI_GLIBC217);
    await correct.arrayBuffer();
  });
  it('shares the old stable-link owner/OS/CPU permission without duplicating or reviving its ticket', async () => {
    const { app, ticket, userId, auth } = await abiTicketFixture(CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK);
    const responses = await Promise.all(Array.from({ length: 6 }, (_, index) => app.request('/api/enroll/v2/ticket', { method: 'POST', headers: ticketHeaders(userId, auth),
      body: JSON.stringify({ version: 2, os: 'linux', arch: 'x64', delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        abiProfile: index % 2 ? CONTROLLED_NODE_ABI_GLIBC217 : CONTROLLED_NODE_ABI_MODERN }) })));
    for (const response of responses) {
      expect(response.status).toBe(200);
      const body = await response.json() as { ticketId: string; ticket: string };
      expect(body.ticketId).toBe(ticket.ticketId); expect(body.ticket).toBe(ticket.ticket);
    }
    expect(await db.queryOne('SELECT COUNT(*)::int AS n FROM controlled_node_enrollments_v2 WHERE owner_user_id=$1', [userId])).toEqual({ n: 1 });
    const revoked = await app.request('/api/enroll/v2/ticket', { method: 'DELETE', headers: ticketHeaders(userId, auth), body: JSON.stringify({ version: 2, os: 'linux', arch: 'x64', delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK, abiProfile: CONTROLLED_NODE_ABI_GLIBC217 }) });
    expect(revoked.status).toBe(200);
    expect((await app.request(`/api/enroll/v2/download?${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_GLIBC217}`, { headers: { authorization: `Bearer ${ticket.ticket}` } })).status).toBe(401);
  });
  it.each([`unknown`, `${CONTROLLED_NODE_ABI_GLIBC217}&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_GLIBC217}`])('rejects invalid/duplicate profile %s without losing ticket state', async (profile) => {
    const { app, ticket } = await abiTicketFixture(CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND);
    expect((await app.request(`/api/enroll/v2/download?${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${profile}`, { headers: { authorization: `Bearer ${ticket.ticket}` } })).status).toBe(400);
    expect(await db.queryOne('SELECT consumed_count FROM controlled_node_enrollments_v2 WHERE id=$1', [ticket.ticketId])).toEqual({ consumed_count: 0 });
  });

  it('GET /api/enroll/v2/availability omits both modern and glibc217 legacy artifacts when no edge build is present', async () => {
    const compatBytes = await writeCompatRelease();
    artifactCatalog = createArtifactCatalog();
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const r = await app.request('/api/enroll/v2/availability', {
      headers: { authorization: `Bearer ${o.accountToken}` },
    });
    expect(r.status).toBe(200);
    const body = await r.json() as {
      available: string[];
      artifacts: Array<{ os: string; arch: string; abiProfile?: string; filename: string; sizeBytes: number; sha256: string }>;
    };
    expect(body.available).toEqual([]);
    expect(body.artifacts).toEqual([]);
    // Catalog still indexes both legacy variants cleanly for explicit/upgrade flows.
    const indexed = await artifactCatalog.listAvailable(exeDir, db);
    const modernLinux = indexed.find((a) => a.os === 'linux' && a.arch === 'x64' && !a.abiProfile);
    const compatLinux = indexed.find((a) => a.os === 'linux' && a.arch === 'x64' && a.abiProfile === CONTROLLED_NODE_ABI_GLIBC217);
    expect(modernLinux?.sizeBytes).toBe(FAKE_BINARY.length);
    expect(compatLinux?.sizeBytes).toBe(compatBytes.length);
  });
});

describe('edge ABI profile end-to-end enrollment, upgrade, and fences (real PostgreSQL)', () => {
  const EDGE_SIGNER = 'c'.repeat(64);
  const EDGE_LINUX_X64 = Buffer.from('IMCODES_EDGE_LINUX_X64_v1');
  const EDGE_LINUX_ARM64 = Buffer.from('IMCODES_EDGE_LINUX_ARM64_v1');
  const EDGE_MAC_UNIVERSAL = Buffer.from('IMCODES_EDGE_MAC_UNIVERSAL_v1');

  async function writeEdgeReleases(): Promise<void> {
    const specs = [
      { fileName: 'imcodes-edge-linux', os: 'linux', arch: 'x64', bytes: EDGE_LINUX_X64 },
      { fileName: 'imcodes-edge-linux-arm64', os: 'linux', arch: 'arm64', bytes: EDGE_LINUX_ARM64 },
      { fileName: 'imcodes-edge-macos', os: 'darwin', arch: 'universal', bytes: EDGE_MAC_UNIVERSAL },
      { fileName: 'imcodes-edge.exe', os: 'win32', arch: 'x64', bytes: FAKE_WINDOWS_SIGNED_PE, signer: EDGE_SIGNER },
    ] as const;
    await Promise.all(specs.map(async (spec) => {
      await writeFile(join(exeDir, spec.fileName), spec.bytes);
      await writeFile(join(exeDir, `${spec.fileName}.manifest.json`), JSON.stringify({
        schemaVersion: 1,
        artifact: {
          fileName: spec.fileName,
          os: spec.os,
          arch: spec.arch,
          abiProfile: CONTROLLED_NODE_ABI_EDGE,
          size: spec.bytes.length,
          sha256: sha256(spec.bytes),
          ...('signer' in spec ? { authenticodeSignerSha256: spec.signer } : {}),
        },
        build: { commit: 'b'.repeat(40), version: '2026.12.1-edge.1' },
      }));
    }));
  }

  afterEach(async () => {
    await Promise.all(
      ['imcodes-edge-linux', 'imcodes-edge-linux-arm64', 'imcodes-edge-macos', 'imcodes-edge.exe'].map(
        (name) => rm(join(exeDir, name), { force: true }).then(() => rm(join(exeDir, `${name}.manifest.json`), { force: true })),
      ),
    );
  });

  it('supports linux:arm64, mac:universal->arm64, linux:x64, and win:x64 (PE trailer) edge flow while enforcing 409/400 ABI fences', async () => {
    await writeEdgeReleases();
    artifactCatalog = createArtifactCatalog();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const auth = await owner(userId);
    const app = buildApp();

    // 1. linux:arm64 stays rejected for modern, linux-glibc217, and unknown at mint; omitted defaults to edge (200).
    for (const badAbi of [CONTROLLED_NODE_ABI_MODERN, CONTROLLED_NODE_ABI_GLIBC217, 'unknown']) {
      const badMint = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, auth),
        body: JSON.stringify({
          version: 2, os: 'linux', arch: 'arm64', abiProfile: badAbi,
        }),
      });
      expect(badMint.status).toBe(400);
    }
    const defaultArmMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, auth),
      body: JSON.stringify({ version: 2, os: 'linux', arch: 'arm64' }),
    });
    expect(defaultArmMint.status).toBe(200);
    expect(await defaultArmMint.json()).toMatchObject({
      abiProfile: CONTROLLED_NODE_ABI_EDGE,
      filename: 'imcodes-edge-linux-arm64',
    });

    // 2. Availability lists strictly the 4 edge artifacts and omits retired modern/glibc217 artifacts even when mixed on disk.
    const availRes = await app.request('/api/enroll/v2/availability', {
      headers: { authorization: `Bearer ${auth.accountToken}` },
    });
    expect(availRes.status).toBe(200);
    const avail = await availRes.json() as {
      available: string[];
      artifacts: Array<{ os: string; arch: string; abiProfile?: string; filename: string; sha256: string }>;
    };
    expect(avail.available).toEqual(['win', 'mac', 'linux']);
    expect(avail.artifacts.map((a) => `${a.os}:${a.arch}:${a.filename}:${a.abiProfile ?? 'missing'}`)).toEqual([
      `win:x64:imcodes-edge.exe:${CONTROLLED_NODE_ABI_EDGE}`,
      `mac:universal:imcodes-edge-macos:${CONTROLLED_NODE_ABI_EDGE}`,
      `linux:x64:imcodes-edge-linux:${CONTROLLED_NODE_ABI_EDGE}`,
      `linux:arm64:imcodes-edge-linux-arm64:${CONTROLLED_NODE_ABI_EDGE}`,
    ]);

    // 3. linux:arm64 install_command mint -> install-payload -> install-executable -> redeem -> node-artifact upgrade.
    const armMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, auth),
      body: JSON.stringify({
        version: 2, os: 'linux', arch: 'arm64', abiProfile: CONTROLLED_NODE_ABI_EDGE,
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
      }),
    });
    expect(armMint.status).toBe(200);
    const armTicket = await armMint.json() as { ticket: string; ticketId: string; abiProfile: string; filename: string; installCommand: string };
    expect(armTicket.abiProfile).toBe(CONTROLLED_NODE_ABI_EDGE);
    expect(armTicket.filename).toBe('imcodes-edge-linux-arm64');

    // Cross-ABI payload exchange rejected without consuming slot.
    expect((await app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: armTicket.ticket }),
    })).status).toBe(409);

    const armPayloadRes = await app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `ticket=${encodeURIComponent(armTicket.ticket)}&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_EDGE}`,
    });
    expect(armPayloadRes.status).toBe(200);
    const armPayload = await armPayloadRes.json() as ControlledNodeInstallPayloadResponse;
    expect(armPayload.abiProfile).toBe(CONTROLLED_NODE_ABI_EDGE);
    expect(armPayload.sha256).toBe(sha256(EDGE_LINUX_ARM64));
    expect(armPayload.enrollment.abiProfile).toBe(CONTROLLED_NODE_ABI_EDGE);

    const armBinPath = new URL(armPayload.artifactUrl).pathname + new URL(armPayload.artifactUrl).search;
    const armBinRes = await app.request(armBinPath);
    expect(armBinRes.status).toBe(200);
    expect(armBinRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.ABI_PROFILE)).toBe(CONTROLLED_NODE_ABI_EDGE);
    expect(Buffer.from(await armBinRes.arrayBuffer())).toEqual(EDGE_LINUX_ARM64);

    // linux:arm64 modern redeem is rejected 400; edge redeem succeeds and stores servers.abi_profile='edge'.
    const armNodeToken = hex(32);
    expect((await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2, installId: `arm-${hex(8)}`, nodeTokenHash: sha256(armNodeToken),
        hostname: 'edge-arm64', os: 'linux', arch: 'arm64', enrollToken: armPayload.enrollment.enrollToken,
      }),
    })).status).toBe(400);

    const armRedeemRes = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2, installId: `arm-${hex(8)}`, nodeTokenHash: sha256(armNodeToken),
        hostname: 'edge-arm64', os: 'linux', arch: 'arm64', enrollToken: armPayload.enrollment.enrollToken,
        abiProfile: CONTROLLED_NODE_ABI_EDGE,
      }),
    });
    expect(armRedeemRes.status).toBe(200);
    const armRedeemed = await armRedeemRes.json() as { serverId: string; abiProfile: string };
    expect(armRedeemed.abiProfile).toBe(CONTROLLED_NODE_ABI_EDGE);
    expect(await db.queryOne('SELECT os, arch, abi_profile FROM servers WHERE id=$1', [armRedeemed.serverId])).toEqual({
      os: 'linux', arch: 'arm64', abi_profile: CONTROLLED_NODE_ABI_EDGE,
    });

    const armHeaders = { authorization: `Bearer ${armNodeToken}`, 'X-Server-Id': armRedeemed.serverId };
    const armUpgradeRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${armRedeemed.serverId}&os=linux&arch=arm64&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_EDGE}`,
      { headers: armHeaders },
    );
    expect(armUpgradeRes.status).toBe(200);
    expect(armUpgradeRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.ABI_PROFILE)).toBe(CONTROLLED_NODE_ABI_EDGE);
    expect(Buffer.from(await armUpgradeRes.arrayBuffer())).toEqual(EDGE_LINUX_ARM64);

    // 4. Windows edge browser download embeds PE Authenticode enrollment container; upgrade enforces Authenticode + 409 mismatch fences.
    const winMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, auth),
      body: JSON.stringify({ version: 2, os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE }),
    });
    expect(winMint.status).toBe(200);
    const winTicket = await winMint.json() as { ticket: string; filename: string };
    expect(winTicket.filename).toBe('imcodes-edge.exe');

    const winDlRes = await app.request(`/api/enroll/v2/download?${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_EDGE}`, {
      headers: { authorization: `Bearer ${winTicket.ticket}` },
    });
    expect(winDlRes.status).toBe(200);
    expect(winDlRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.ABI_PROFILE)).toBe(CONTROLLED_NODE_ABI_EDGE);
    const winDownloaded = Buffer.from(await winDlRes.arrayBuffer());
    const winDecoded = decodeEnrollmentTrailerWithRange(winDownloaded);
    expect(winDecoded?.blob.abiProfile).toBe(CONTROLLED_NODE_ABI_EDGE);
    const winPe = inspectWindowsAuthenticodeEnrollmentContainer(
      winDownloaded.subarray(0, Math.min(winDownloaded.length, 4096)),
      winDownloaded.length,
      winDownloaded,
      0,
      winDecoded!.trailerStart,
      winDecoded!.trailerLength,
    );
    expect(winPe).not.toBeNull();
    const winRestored = Buffer.from(winDownloaded.subarray(0, winPe!.signedArtifactSize));
    winRestored.writeUInt32LE(winPe!.originalCertificateTableSize, winPe!.sizeFieldOffset);
    expect(winRestored).toEqual(FAKE_WINDOWS_SIGNED_PE);
    const winBlob = winDecoded!.blob;

    const winToken = hex(32);
    const winRedeem = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2, installId: `win-${hex(8)}`, nodeTokenHash: sha256(winToken),
        hostname: 'edge-win', os: 'win', arch: 'x64', enrollToken: winBlob.enrollToken, abiProfile: CONTROLLED_NODE_ABI_EDGE,
      }),
    });
    expect(winRedeem.status).toBe(200);
    const winServer = await winRedeem.json() as { serverId: string };
    const winUpgradeHeaders = { authorization: `Bearer ${winToken}`, 'X-Server-Id': winServer.serverId };

    // Edge Win node requesting omitted/modern/glibc217 gets 409 abi_profile_mismatch.
    expect((await app.request(`/api/enroll/v2/node-artifact?serverId=${winServer.serverId}&os=win&arch=x64`, { headers: winUpgradeHeaders })).status).toBe(409);
    const winOkUpgrade = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winServer.serverId}&os=win&arch=x64&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_EDGE}`,
      { headers: winUpgradeHeaders },
    );
    expect(winOkUpgrade.status).toBe(200);
    expect(winOkUpgrade.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.AUTHENTICODE_SIGNER_SHA256)).toBe(EDGE_SIGNER);
    expect(Buffer.from(await winOkUpgrade.arrayBuffer())).toEqual(FAKE_WINDOWS_SIGNED_PE);

    // 5. Existing modern/glibc217 node requesting abiProfile=edge is rejected with 409 abi_profile_mismatch.
    const modLinuxMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, auth),
      body: JSON.stringify({ version: 2, os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_MODERN }),
    });
    const modTicket = await modLinuxMint.json() as { ticket: string };
    const modDl = await app.request('/api/enroll/v2/download', { headers: { authorization: `Bearer ${modTicket.ticket}` } });
    const modBlob = decodeEnrollmentTrailer(Buffer.from(await modDl.arrayBuffer()))!;
    const modToken = hex(32);
    const modRedeem = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2, installId: `mod-${hex(8)}`, nodeTokenHash: sha256(modToken),
        hostname: 'mod-linux', os: 'linux', arch: 'x64', enrollToken: modBlob.enrollToken,
      }),
    });
    const modServer = await modRedeem.json() as { serverId: string };
    expect((await app.request(
      `/api/enroll/v2/node-artifact?serverId=${modServer.serverId}&os=linux&arch=x64&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_EDGE}`,
      { headers: { authorization: `Bearer ${modToken}`, 'X-Server-Id': modServer.serverId } },
    )).status).toBe(409);

    // 6. macOS universal remote_link for edge redeems cleanly with runtime arch arm64 and upgrades macOS universal.
    const macRemoteMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, auth),
      body: JSON.stringify({
        version: 2, os: 'mac', arch: 'universal', abiProfile: CONTROLLED_NODE_ABI_EDGE,
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(macRemoteMint.status).toBe(200);
    const macTicket = await macRemoteMint.json() as { ticket: string; filename: string };
    expect(macTicket.filename).toBe('imcodes-edge-macos');
    const macDl = await app.request(`/api/enroll/v2/download?${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_EDGE}`, {
      headers: { authorization: `Bearer ${macTicket.ticket}` },
    });
    expect(macDl.status).toBe(200);
    const macBlob = decodeEnrollmentTrailer(Buffer.from(await macDl.arrayBuffer()))!;
    expect(macBlob.abiProfile).toBe(CONTROLLED_NODE_ABI_EDGE);
    const macToken = hex(32);
    const macRedeem = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2, installId: `mac-${hex(8)}`, nodeTokenHash: sha256(macToken),
        hostname: 'edge-mac', os: 'mac', arch: 'arm64', enrollToken: macBlob.enrollToken, abiProfile: CONTROLLED_NODE_ABI_EDGE,
      }),
    });
    expect(macRedeem.status).toBe(200);
    const macServer = await macRedeem.json() as { serverId: string };
    const macUpgrade = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${macServer.serverId}&os=mac&arch=arm64&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_EDGE}`,
      { headers: { authorization: `Bearer ${macToken}`, 'X-Server-Id': macServer.serverId } },
    );
    expect(macUpgrade.status).toBe(200);
    expect(Buffer.from(await macUpgrade.arrayBuffer())).toEqual(EDGE_MAC_UNIVERSAL);
  });

  it('binds selected ABI on stable remote_link conflict reuse across modern->edge-only, edge-only->modern, simultaneous, and grouped rollout orders', async () => {
    const restoreModernLinux = async () => {
      await writeFile(join(exeDir, 'imcodes-node-linux'), FAKE_BINARY);
      await writeManifest('imcodes-node-linux', 'linux', 'x64', FAKE_BINARY);
    };
    const removeModernLinux = async () => {
      await rm(join(exeDir, 'imcodes-node-linux'), { force: true });
      await rm(join(exeDir, 'imcodes-node-linux.manifest.json'), { force: true });
    };
    const mintRemote = async (
      app: ReturnType<typeof buildApp>,
      userId: string,
      auth: Awaited<ReturnType<typeof owner>>,
      abiProfile?: string,
      teamId?: string,
    ) => {
      const res = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, auth),
        body: JSON.stringify({
          version: 2,
          os: 'linux',
          arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
          ...(abiProfile ? { abiProfile } : {}),
          ...(teamId ? { teamId } : {}),
        }),
      });
      expect(res.status).toBe(200);
      return res.json() as Promise<{ ticketId: string; ticket: string; abiProfile?: string; filename: string; sha256: string }>;
    };
    const downloadAndRedeem = async (
      app: ReturnType<typeof buildApp>,
      ticket: string,
      abiProfile?: string,
    ) => {
      const qs = abiProfile ? `?${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${abiProfile}` : '';
      const dl = await app.request(`/api/enroll/v2/download${qs}`, {
        headers: { authorization: `Bearer ${ticket}` },
      });
      expect(dl.status).toBe(200);
      const bytes = Buffer.from(await dl.arrayBuffer());
      const blob = decodeEnrollmentTrailer(bytes)!;
      const redeemProfile = abiProfile ?? CONTROLLED_NODE_ABI_MODERN;
      expect(normalizeControlledNodeAbiProfile(blob.abiProfile)).toBe(redeemProfile);
      expect('abiProfile' in blob).toBe(redeemProfile !== CONTROLLED_NODE_ABI_MODERN);
      const token = hex(32);
      const redeem = await app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 2,
          installId: `inst-${hex(8)}`,
          nodeTokenHash: sha256(token),
          hostname: `host-${redeemProfile}`,
          os: 'linux',
          arch: 'x64',
          enrollToken: blob.enrollToken,
          ...(abiProfile ? { abiProfile } : {}),
        }),
      });
      expect(redeem.status).toBe(200);
      const body = await redeem.json() as { serverId: string; abiProfile?: string };
      expect(normalizeControlledNodeAbiProfile(body.abiProfile)).toBe(redeemProfile);
      expect('abiProfile' in body).toBe(redeemProfile !== CONTROLLED_NODE_ABI_MODERN);
      expect(await db.queryOne('SELECT abi_profile FROM servers WHERE id = $1', [body.serverId])).toEqual({
        abi_profile: redeemProfile,
      });
      return { bytes, body };
    };

    // Case 1: existing modern stable remote_link -> modern temporarily unavailable, only edge built -> mint edge -> consumes edge & preserves modern.
    const u1 = `u_${hex(4)}`;
    await createUser(db, u1);
    const a1 = await owner(u1);
    let app = buildApp();
    const u1Modern = await mintRemote(app, u1, a1, CONTROLLED_NODE_ABI_MODERN);
    expect(u1Modern.filename).toBe('imcodes-node-linux');

    await writeEdgeReleases();
    await removeModernLinux();
    artifactCatalog = createArtifactCatalog();
    app = buildApp();

    const u1Edge = await mintRemote(app, u1, a1, CONTROLLED_NODE_ABI_EDGE);
    expect(u1Edge.ticketId).toBe(u1Modern.ticketId);
    expect(u1Edge.ticket).toBe(u1Modern.ticket);
    expect(u1Edge.abiProfile).toBe(CONTROLLED_NODE_ABI_EDGE);
    expect(u1Edge.filename).toBe('imcodes-edge-linux');
    expect(u1Edge.sha256).toBe(sha256(EDGE_LINUX_X64));

    const u1Row = await db.queryOne<{ abi_profile: string; abi_variants: Record<string, string> }>(
      'SELECT abi_profile, abi_variants FROM controlled_node_enrollments_v2 WHERE id = $1',
      [u1Modern.ticketId],
    );
    expect(u1Row?.abi_profile).toBe(CONTROLLED_NODE_ABI_MODERN);
    expect(u1Row?.abi_variants[CONTROLLED_NODE_ABI_EDGE]).toBe(sha256(EDGE_LINUX_X64));

    const u1EdgeConsume = await downloadAndRedeem(app, u1Edge.ticket, CONTROLLED_NODE_ABI_EDGE);
    expect(u1EdgeConsume.bytes.subarray(0, EDGE_LINUX_X64.length)).toEqual(EDGE_LINUX_X64);
    expect((await app.request(`/api/enroll/v2/download?${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_GLIBC217}`, {
      headers: { authorization: `Bearer ${u1Edge.ticket}` },
    })).status).toBe(409);

    await restoreModernLinux();
    artifactCatalog = createArtifactCatalog();
    app = buildApp();
    const u1ModernConsume = await downloadAndRedeem(app, u1Modern.ticket);
    expect(u1ModernConsume.bytes.subarray(0, FAKE_BINARY.length)).toEqual(FAKE_BINARY);

    // Case 2: edge-only remote_link created first -> modern later published -> default/modern rejected until minted -> mint modern keeps edge primary & binds modern variant.
    const u2 = `u_${hex(4)}`;
    await createUser(db, u2);
    const a2 = await owner(u2);
    await removeModernLinux();
    artifactCatalog = createArtifactCatalog();
    app = buildApp();

    const u2Edge = await mintRemote(app, u2, a2, CONTROLLED_NODE_ABI_EDGE);
    expect(u2Edge.abiProfile).toBe(CONTROLLED_NODE_ABI_EDGE);
    expect(u2Edge.filename).toBe('imcodes-edge-linux');

    await restoreModernLinux();
    artifactCatalog = createArtifactCatalog();
    app = buildApp();

    // Before minting modern, edge-only stable link still rejects modern.
    expect((await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${u2Edge.ticket}` },
    })).status).toBe(409);

    const u2Modern = await mintRemote(app, u2, a2, CONTROLLED_NODE_ABI_MODERN);
    expect(u2Modern.ticketId).toBe(u2Edge.ticketId);
    expect(u2Modern.ticket).toBe(u2Edge.ticket);
    expect('abiProfile' in u2Modern).toBe(false);
    expect(u2Modern.filename).toBe('imcodes-node-linux');
    expect(u2Modern.sha256).toBe(sha256(FAKE_BINARY));

    const u2Row = await db.queryOne<{ abi_profile: string; abi_variants: Record<string, string> }>(
      'SELECT abi_profile, abi_variants FROM controlled_node_enrollments_v2 WHERE id = $1',
      [u2Edge.ticketId],
    );
    expect(u2Row?.abi_profile).toBe(CONTROLLED_NODE_ABI_EDGE);
    expect(u2Row?.abi_variants[CONTROLLED_NODE_ABI_MODERN]).toBe(sha256(FAKE_BINARY));

    const u2ModernConsume = await downloadAndRedeem(app, u2Modern.ticket);
    expect(u2ModernConsume.bytes.subarray(0, FAKE_BINARY.length)).toEqual(FAKE_BINARY);
    const u2EdgeStillWorks = await downloadAndRedeem(app, u2Edge.ticket, CONTROLLED_NODE_ABI_EDGE);
    expect(u2EdgeStillWorks.bytes.subarray(0, EDGE_LINUX_X64.length)).toEqual(EDGE_LINUX_X64);

    // Case 3: simultaneous availability + grouped stable remote_link reuse.
    const teamId = `team_edge_${hex(4)}`;
    const now = Date.now();
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'free', $4)`,
      [teamId, 'Edge Group', u2, now],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)`,
      [teamId, u2, now],
    );
    const gModern = await mintRemote(app, u2, a2, CONTROLLED_NODE_ABI_MODERN, teamId);
    const gEdge = await mintRemote(app, u2, a2, CONTROLLED_NODE_ABI_EDGE, teamId);
    const gModernAgain = await mintRemote(app, u2, a2, CONTROLLED_NODE_ABI_MODERN, teamId);
    expect(gEdge.ticketId).toBe(gModern.ticketId);
    expect(gEdge.ticket).toBe(gModern.ticket);
    expect(gModernAgain.ticketId).toBe(gModern.ticketId);
    expect(gModernAgain.ticket).toBe(gModern.ticket);
    await downloadAndRedeem(app, gEdge.ticket, CONTROLLED_NODE_ABI_EDGE);
    await downloadAndRedeem(app, gModernAgain.ticket);
    expect((await app.request(`/api/enroll/v2/download?${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_GLIBC217}`, {
      headers: { authorization: `Bearer ${gEdge.ticket}` },
    })).status).toBe(409);
  });

  it('defaults omitted abiProfile on POST /api/enroll/v2/ticket to edge across win, mac, linux x64, and linux arm64', async () => {
    await writeEdgeReleases();
    artifactCatalog = createArtifactCatalog();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const auth = await owner(userId);
    const app = buildApp();

    for (const [os, arch, expectedFile] of [
      ['win', 'x64', 'imcodes-edge.exe'],
      ['mac', 'universal', 'imcodes-edge-macos'],
      ['linux', 'x64', 'imcodes-edge-linux'],
      ['linux', 'arm64', 'imcodes-edge-linux-arm64'],
    ] as const) {
      const res = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, auth),
        body: JSON.stringify({ version: 2, os, arch }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        os,
        arch,
        abiProfile: CONTROLLED_NODE_ABI_EDGE,
        filename: expectedFile,
      });
    }
  });

  it('bridges legacy modern and linux-glibc217 node-artifact upgrades (streaming and external redirect) to published edge binaries with legacy headers', async () => {
    await writeEdgeReleases();
    // Deliberately omit desktop-release-* and remote-desktop-worker to prove TS->Rust bridge does not couple to TS desktop release manifests.
    const pin = CONTROLLED_NODE_ABI_PROFILES.GLIBC217;
    const compatBytes = Buffer.from('IMCODES_LEGACY_COMPAT_BINARY');
    await writeFile(join(exeDir, pin.fileName), compatBytes);
    await writeFile(join(exeDir, `${pin.fileName}.manifest.json`), JSON.stringify({
      schemaVersion: 1,
      artifact: {
        fileName: pin.fileName,
        os: 'linux',
        arch: 'x64',
        abiProfile: CONTROLLED_NODE_ABI_GLIBC217,
        size: compatBytes.length,
        sha256: sha256(compatBytes),
      },
      toolchain: {
        nodeProvider: pin.provider,
        nodeVersion: pin.nodeVersion,
        nodeArchive: pin.nodeArchive,
        nodeArchiveSha256: pin.nodeArchiveSha256,
        nodeBinarySha256: pin.nodeBinarySha256,
        seaBlobSha256: 'e'.repeat(64),
      },
      build: { version: '2026.7.1234-dev.5' },
    }));
    await rm(join(exeDir, 'imcodes-node-macos'), { recursive: true, force: true });
    await writeFile(join(exeDir, 'imcodes-node-macos'), FAKE_BINARY);
    await writeManifest('imcodes-node-macos', 'darwin', 'universal', FAKE_BINARY);

    artifactCatalog = createArtifactCatalog();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const auth = await owner(userId);
    const app = buildApp();

    async function enrollLegacyNode(opts: {
      os: 'win' | 'mac' | 'linux';
      arch: 'x64' | 'universal' | 'arm64';
      abiProfile: typeof CONTROLLED_NODE_ABI_MODERN | typeof CONTROLLED_NODE_ABI_GLIBC217;
    }) {
      const ticketArch = opts.os === 'mac' ? 'universal' : 'x64';
      const mint = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, auth),
        body: JSON.stringify({
          version: 2,
          os: opts.os,
          arch: ticketArch,
          abiProfile: opts.abiProfile,
        }),
      });
      expect(mint.status).toBe(200);
      const minted = await mint.json() as { ticket: string };
      const dl = await app.request(`/api/enroll/v2/download?${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${opts.abiProfile}`, {
        headers: { authorization: `Bearer ${minted.ticket}` },
      });
      expect(dl.status).toBe(200);
      const dlBytes = Buffer.from(await dl.arrayBuffer());
      const blob = opts.os === 'win'
        ? decodeEnrollmentTrailerWithRange(dlBytes)!.blob
        : decodeEnrollmentTrailer(dlBytes)!;
      const nodeToken = hex(32);
      const redeem = await app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 2,
          installId: `bridge-${hex(8)}`,
          nodeTokenHash: sha256(nodeToken),
          hostname: `bridge-${opts.os}`,
          os: opts.os,
          arch: opts.arch,
          enrollToken: blob.enrollToken,
          ...(opts.abiProfile !== CONTROLLED_NODE_ABI_MODERN ? { abiProfile: opts.abiProfile } : {}),
        }),
      });
      expect(redeem.status).toBe(200);
      const redeemed = await redeem.json() as { serverId: string };
      return { serverId: redeemed.serverId, nodeToken };
    }

    const legacyWin = await enrollLegacyNode({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_MODERN });
    const legacyMac = await enrollLegacyNode({ os: 'mac', arch: 'arm64', abiProfile: CONTROLLED_NODE_ABI_MODERN });
    const legacyLinux = await enrollLegacyNode({ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_MODERN });
    const legacyCompat = await enrollLegacyNode({ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_GLIBC217 });

    // Deployed TS `modern` Windows x64 and Linux x64 clients unconditionally download
    // same-version remote-desktop-worker sidecars during upgrade, so bridge stays gated until
    // matching `2026.12.1-edge.1` workers exist (macOS & glibc217 skip them).
    const blockedWin = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${legacyWin.serverId}&os=win&arch=x64`,
      { headers: { authorization: `Bearer ${legacyWin.nodeToken}`, 'X-Server-Id': legacyWin.serverId } },
    );
    expect(blockedWin.status).toBe(503);
    expect(await blockedWin.json()).toMatchObject({ error: 'remote_desktop_worker_not_built' });

    const blockedLinux = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${legacyLinux.serverId}&os=linux&arch=x64`,
      { headers: { authorization: `Bearer ${legacyLinux.nodeToken}`, 'X-Server-Id': legacyLinux.serverId } },
    );
    expect(blockedLinux.status).toBe(503);
    expect(await blockedLinux.json()).toMatchObject({ error: 'remote_desktop_worker_not_built' });

    await writeRemoteDesktopRelease('2026.12.1-edge.1');
    const linuxWorkerDir = join(exeDir, 'remote-desktop-worker', REMOTE_DESKTOP_LINUX_WORKER_PLATFORM_DIR);
    await mkdir(linuxWorkerDir, { recursive: true });
    const linuxWorkerBytes = Buffer.from('FAKE_LINUX_RD_WORKER_EDGE_BRIDGE');
    await writeFile(join(linuxWorkerDir, REMOTE_DESKTOP_LINUX_WORKER_FILENAME), linuxWorkerBytes);
    await writeFile(
      join(linuxWorkerDir, `${REMOTE_DESKTOP_LINUX_WORKER_FILENAME}${REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}`),
      JSON.stringify({
        schemaVersion: 1,
        artifact: {
          fileName: REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
          os: 'linux',
          arch: 'x64',
          size: linuxWorkerBytes.length,
          sha256: sha256(linuxWorkerBytes),
        },
        build: { source: 'test', version: '2026.12.1-edge.1' },
      }),
    );

    for (const check of [
      {
        node: legacyWin,
        query: `os=win&arch=x64`,
        expectedAbi: CONTROLLED_NODE_ABI_MODERN,
        expectedFilename: 'imcodes-node.exe',
        expectedBytes: FAKE_WINDOWS_SIGNED_PE,
        expectedSigner: EDGE_SIGNER,
      },
      {
        node: legacyMac,
        query: `os=mac&arch=universal`,
        expectedAbi: CONTROLLED_NODE_ABI_MODERN,
        expectedFilename: 'imcodes-node-macos',
        expectedBytes: EDGE_MAC_UNIVERSAL,
      },
      {
        node: legacyLinux,
        query: `os=linux&arch=x64`,
        expectedAbi: CONTROLLED_NODE_ABI_MODERN,
        expectedFilename: 'imcodes-node-linux',
        expectedBytes: EDGE_LINUX_X64,
      },
      {
        node: legacyCompat,
        query: `os=linux&arch=x64&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_GLIBC217}`,
        expectedAbi: CONTROLLED_NODE_ABI_GLIBC217,
        expectedFilename: pin.fileName,
        expectedBytes: EDGE_LINUX_X64,
      },
    ]) {
      const res = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${check.node.serverId}&${check.query}`,
        { headers: { authorization: `Bearer ${check.node.nodeToken}`, 'X-Server-Id': check.node.serverId } },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.ABI_PROFILE)).toBe(check.expectedAbi);
      expect(res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.FILENAME)).toBe(check.expectedFilename);
      expect(res.headers.get('Content-Disposition')).toBe(`attachment; filename="${check.expectedFilename}"`);
      expect(res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('2026.12.1-edge.1');
      expect(res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(sha256(check.expectedBytes));
      expect(res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SIZE_BYTES)).toBe(String(check.expectedBytes.length));
      expect(res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.RELEASE_MANIFEST_SHA256)).toBeNull();
      if (check.expectedSigner) {
        expect(res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.AUTHENTICODE_SIGNER_SHA256)).toBe(check.expectedSigner);
      }
      expect(Buffer.from(await res.arrayBuffer())).toEqual(check.expectedBytes);
    }

    // Verify external redirect resolves the edge artifact URL while carrying legacy filename/abi headers and omitting release manifest sha256.
    await writeFile(join(exeDir, CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME), JSON.stringify({
      schemaVersion: CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
      version: '2026.12.1-edge.1',
      generatedAt: new Date().toISOString(),
      artifacts: {
        'node:linux:x64:edge': {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
          os: 'linux',
          arch: 'x64',
          abiProfile: CONTROLLED_NODE_ABI_EDGE,
          assetFilename: 'imcodes-edge-linux',
          relativePath: 'imcodes-edge-linux',
          sha256: sha256(EDGE_LINUX_X64),
          sizeBytes: EDGE_LINUX_X64.length,
          version: '2026.12.1-edge.1',
        },
        'node:linux:x64': {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
          os: 'linux',
          arch: 'x64',
          abiProfile: CONTROLLED_NODE_ABI_MODERN,
          assetFilename: 'imcodes-node-linux',
          relativePath: 'imcodes-node-linux',
          sha256: sha256(FAKE_BINARY),
          sizeBytes: FAKE_BINARY.length,
          version: '2026.7.1234-dev.5',
        },
      },
    }));
    const redirectApp = new Hono();
    redirectApp.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = {
        DB: db,
        BOT_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
        JWT_SIGNING_KEY: 'unused',
        SERVER_URL: 'http://localhost',
        CONTROLLED_NODE_ARTIFACT_GITHUB_REPO: 'im4codes/imcodes',
      };
      await next();
    });
    redirectApp.route('/api/enroll', createEnrollRoutes(artifactCatalog));
    const redirectRes = await redirectApp.request(
      `/api/enroll/v2/node-artifact?serverId=${legacyCompat.serverId}&os=linux&arch=x64&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_GLIBC217}`,
      {
        headers: {
          authorization: `Bearer ${legacyCompat.nodeToken}`,
          'X-Server-Id': legacyCompat.serverId,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
        },
      },
    );
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('Location')).toContain('imcodes-edge-linux');
    expect(redirectRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.ABI_PROFILE)).toBe(CONTROLLED_NODE_ABI_GLIBC217);
    expect(redirectRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.FILENAME)).toBe(pin.fileName);
    expect(redirectRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(sha256(EDGE_LINUX_X64));
    expect(redirectRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SIZE_BYTES)).toBe(String(EDGE_LINUX_X64.length));
    expect(redirectRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('2026.12.1-edge.1');
    expect(redirectRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.RELEASE_MANIFEST_SHA256)).toBeNull();
  });

  it('never bridges asset=node to edge for FULL or legacy null node_role daemons across GET, HEAD, or external redirect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'edge-role-fence-'));
    const prevExeDir = process.env.IMCODES_NODE_EXE_DIR;
    process.env.IMCODES_NODE_EXE_DIR = dir;
    try {
    const EDGE_LINUX = Buffer.from('edge-linux-role-fence');
    const MODERN_LINUX = Buffer.from('modern-linux-role-fence');
    const WRITE_EDGE = async () => {
      await writeFile(join(dir, 'imcodes-edge-linux'), EDGE_LINUX);
      await writeFile(join(dir, 'imcodes-edge-linux.manifest.json'), JSON.stringify({
        schemaVersion: 1,
        artifact: {
          os: 'linux',
          arch: 'x64',
          abiProfile: CONTROLLED_NODE_ABI_EDGE,
          fileName: 'imcodes-edge-linux',
          size: EDGE_LINUX.length,
          sha256: sha256(EDGE_LINUX),
        },
        build: { version: '2026.12.1-edge.1' },
      }));
    };
    await WRITE_EDGE();

    const userId = 'u_' + hex(4);
    await createUser(db, userId);

    const makeRoleServer = async (nodeRole: 'full') => {
      const serverId = 'srv_' + hex(4);
      const token = 'tok_' + hex(8);
      await db.execute(
        `INSERT INTO servers (id, user_id, name, token_hash, status, node_role, exec_enabled, os, arch, created_at)
         VALUES ($1, $2, $3, $4, 'online', $5, TRUE, 'linux', 'x64', $6)`,
        [serverId, userId, `role-${nodeRole}`, sha256(token), nodeRole, Date.now()],
      );
      return { serverId, token };
    };

    const fullDaemon = await makeRoleServer(NODE_ROLE.FULL);
    const app = buildApp();

    // Only edge exists: FULL role requests for asset=node (modern) MUST fail 503 executable_not_built.
    for (const method of ['GET', 'HEAD'] as const) {
      const res = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${fullDaemon.serverId}&os=linux&arch=x64&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_MODERN}`,
        {
          method,
          headers: {
            authorization: `Bearer ${fullDaemon.token}`,
            'X-Server-Id': fullDaemon.serverId,
          },
        },
      );
      expect(res.status).toBe(503);
    }

    // Even once a genuine modern artifact exists alongside edge, FULL role MUST receive modern, never edge.
    await writeFile(join(dir, 'imcodes-node-linux'), MODERN_LINUX);
    await writeFile(join(dir, 'imcodes-node-linux.manifest.json'), JSON.stringify({
      schemaVersion: 1,
      artifact: {
        os: 'linux',
        arch: 'x64',
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        fileName: 'imcodes-node-linux',
        size: MODERN_LINUX.length,
        sha256: sha256(MODERN_LINUX),
      },
      build: { version: '2026.7.1234-dev.5' },
    }));
    artifactCatalog.invalidate(dir, 'linux', 'x64', CONTROLLED_NODE_ABI_MODERN);

    const headRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${fullDaemon.serverId}&os=linux&arch=x64&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_MODERN}`,
      {
        method: 'HEAD',
        headers: {
          authorization: `Bearer ${fullDaemon.token}`,
          'X-Server-Id': fullDaemon.serverId,
        },
      },
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.FILENAME)).toBe('imcodes-node-linux');
    expect(headRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(sha256(MODERN_LINUX));

    const getRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${fullDaemon.serverId}&os=linux&arch=x64&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_MODERN}`,
      {
        headers: {
          authorization: `Bearer ${fullDaemon.token}`,
          'X-Server-Id': fullDaemon.serverId,
        },
      },
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.FILENAME)).toBe('imcodes-node-linux');
    expect(Buffer.from(await getRes.arrayBuffer())).toEqual(MODERN_LINUX);

    // With external artifact distribution enabled, FULL daemon redirect targets modern, never edge.
    await writeFile(join(dir, CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME), JSON.stringify({
      schemaVersion: CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
      version: '2026.7.1234-dev.5',
      generatedAt: new Date().toISOString(),
      artifacts: {
        'node:linux:x64': {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
          os: 'linux',
          arch: 'x64',
          abiProfile: CONTROLLED_NODE_ABI_MODERN,
          assetFilename: 'imcodes-node-linux',
          relativePath: 'imcodes-node-linux',
          sha256: sha256(MODERN_LINUX),
          sizeBytes: MODERN_LINUX.length,
          version: '2026.7.1234-dev.5',
        },
        'node:linux:x64:edge': {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
          os: 'linux',
          arch: 'x64',
          abiProfile: CONTROLLED_NODE_ABI_EDGE,
          assetFilename: 'imcodes-edge-linux',
          relativePath: 'imcodes-edge-linux',
          sha256: sha256(EDGE_LINUX),
          sizeBytes: EDGE_LINUX.length,
          version: '2026.12.1-edge.1',
        },
      },
    }));
    const redirectApp = new Hono();
    redirectApp.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = {
        DB: db,
        BOT_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
        JWT_SIGNING_KEY: 'unused',
        SERVER_URL: 'http://localhost',
        CONTROLLED_NODE_ARTIFACT_GITHUB_REPO: 'im4codes/imcodes',
      };
      await next();
    });
    redirectApp.route('/api/enroll', createEnrollRoutes(artifactCatalog));
    const redirectRes = await redirectApp.request(
      `/api/enroll/v2/node-artifact?serverId=${fullDaemon.serverId}&os=linux&arch=x64&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_MODERN}`,
      {
        headers: {
          authorization: `Bearer ${fullDaemon.token}`,
          'X-Server-Id': fullDaemon.serverId,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
        },
      },
    );
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('Location')).toContain('imcodes-node-linux');
    expect(redirectRes.headers.get('Location')).not.toContain('imcodes-edge-linux');
    expect(redirectRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(sha256(MODERN_LINUX));
    } finally {
      if (prevExeDir === undefined) delete process.env.IMCODES_NODE_EXE_DIR;
      else process.env.IMCODES_NODE_EXE_DIR = prevExeDir;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('HEAD /api/enroll/v2/node-artifact', () => {
  it('returns matching version/sha256/size headers and zero body bytes for node, remote-desktop-worker, and remote-desktop-macos-component-set', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);

    const linuxExeBytes = Buffer.from('FAKE_LINUX_NODE_EXE');
    await writeFile(join(exeDir, 'imcodes-node-linux'), linuxExeBytes);
    await writeManifest('imcodes-node-linux', 'linux', 'x64', linuxExeBytes, '2026.7.1234-dev.5');
    await writeRemoteDesktopRelease('2026.7.1234-dev.5');
    const linuxWorkerBytes = Buffer.from('FAKE_LINUX_RD_WORKER');
    const linuxWorkerDir = join(exeDir, 'remote-desktop-worker', REMOTE_DESKTOP_LINUX_WORKER_PLATFORM_DIR);
    await mkdir(linuxWorkerDir, { recursive: true });
    await writeFile(join(linuxWorkerDir, REMOTE_DESKTOP_LINUX_WORKER_FILENAME), linuxWorkerBytes);
    await writeFile(
      join(linuxWorkerDir, `${REMOTE_DESKTOP_LINUX_WORKER_FILENAME}${REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}`),
      JSON.stringify({
        schemaVersion: 1,
        artifact: {
          fileName: REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
          os: 'linux',
          arch: 'x64',
          size: linuxWorkerBytes.length,
          sha256: sha256(linuxWorkerBytes),
        },
        build: { source: 'ci', version: '2026.7.1234-dev.5' },
      }),
    );
    await rm(join(exeDir, 'imcodes-node-macos'), { recursive: true, force: true });
    await writeFile(join(exeDir, 'imcodes-node-macos'), FAKE_BINARY);
    await writeManifest('imcodes-node-macos', 'darwin', 'universal', FAKE_BINARY, '2026.7.1234-dev.5');
    await writeMacosRemoteDesktopRelease('arm64', '2026.7.1234-dev.6');

    const enrollNode = async (os: string, arch: string) => {
      const token = hex(16);
      const serverId = hex(8);
      await db.execute(
        `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, os, arch, node_id)
         VALUES ($1, $2, $3, $4, 'online', $5, $6, TRUE, $7, $8, $9)`,
        [serverId, userId, `head-${os}-${arch}`, sha256(token), Date.now(), NODE_ROLE.CONTROLLED, os, arch, generateControlledNodeId()],
      );
      return { serverId, token };
    };
    const linuxNode = await enrollNode('linux', 'x64');
    const winNode = await enrollNode('win', 'x64');
    const macNode = await enrollNode('mac', 'arm64');
    const full = await owner(userId);

    const cases = [
      {
        label: 'linux node',
        path: `/api/enroll/v2/node-artifact?serverId=${linuxNode.serverId}&os=linux&arch=x64`,
        headers: { authorization: `Bearer ${linuxNode.token}`, 'X-Server-Id': linuxNode.serverId },
      },
      {
        label: 'linux remote-desktop-worker',
        path: `/api/enroll/v2/node-artifact?serverId=${linuxNode.serverId}&os=linux&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER}`,
        headers: {
          authorization: `Bearer ${linuxNode.token}`,
          'X-Server-Id': linuxNode.serverId,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '2',
        },
      },
      {
        label: 'win remote-desktop-worker (controlled)',
        path: `/api/enroll/v2/node-artifact?serverId=${winNode.serverId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER}`,
        headers: {
          authorization: `Bearer ${winNode.token}`,
          'X-Server-Id': winNode.serverId,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '2',
        },
      },
      {
        label: 'win remote-desktop-worker (full daemon)',
        path: `/api/enroll/v2/node-artifact?serverId=${full.serverId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER}`,
        headers: {
          authorization: `Bearer ${full.token}`,
          'X-Server-Id': full.serverId,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '2',
        },
      },
      {
        label: 'mac remote-desktop-macos-component-set',
        path: `/api/enroll/v2/node-artifact?serverId=${macNode.serverId}&os=mac&arch=arm64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_MACOS_COMPONENT_SET}`,
        headers: {
          authorization: `Bearer ${macNode.token}`,
          'X-Server-Id': macNode.serverId,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '2',
        },
      },
    ];

    for (const c of cases) {
      const headRes = await app.request(c.path, { method: 'HEAD', headers: c.headers });
      const getRes = await app.request(c.path, { method: 'GET', headers: c.headers });
      expect(headRes.status, c.label).toBe(200);
      expect(getRes.status, c.label).toBe(200);
      expect(Buffer.from(await headRes.arrayBuffer()).byteLength, `${c.label} zero body`).toBe(0);
      const getBody = Buffer.from(await getRes.arrayBuffer());
      expect(getBody.byteLength, `${c.label} non-empty GET body`).toBeGreaterThan(0);
      for (const headerName of [
        CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION,
        CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256,
        CONTROLLED_NODE_ARTIFACT_HEADERS.SIZE_BYTES,
        CONTROLLED_NODE_ARTIFACT_HEADERS.FILENAME,
        'content-length',
      ]) {
        expect(headRes.headers.get(headerName), `${c.label} ${headerName}`).toBe(getRes.headers.get(headerName));
      }
    }
  });

  it('enforces 401/403/400/503 on HEAD identically to GET', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const token = hex(16);
    const serverId = hex(8);
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at, node_role, exec_enabled, os, arch, node_id)
       VALUES ($1, $2, 'head-auth-linux', $3, 'online', $4, $5, TRUE, 'linux', 'x64', $6)`,
      [serverId, userId, sha256(token), Date.now(), NODE_ROLE.CONTROLLED, generateControlledNodeId()],
    );

    const checkPair = async (path: string, headers: Record<string, string>, expectedStatus: number) => {
      const headRes = await app.request(path, { method: 'HEAD', headers });
      const getRes = await app.request(path, { method: 'GET', headers });
      expect(headRes.status, path).toBe(expectedStatus);
      expect(getRes.status, path).toBe(expectedStatus);
      expect(Buffer.from(await headRes.arrayBuffer()).byteLength, path).toBe(0);
      await getRes.arrayBuffer();
    };

    const validHeaders = { authorization: `Bearer ${token}`, 'X-Server-Id': serverId };
    await checkPair(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=linux&arch=x64`, { authorization: 'Bearer wrong-token' }, 401);
    await checkPair(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=x64`, validHeaders, 403);
    await checkPair(`/api/enroll/v2/node-artifact?serverId=${serverId}&os=win&arch=arm64`, validHeaders, 400);
    await rm(join(exeDir, 'remote-desktop-worker', REMOTE_DESKTOP_LINUX_WORKER_PLATFORM_DIR), { recursive: true, force: true });
    await checkPair(
      `/api/enroll/v2/node-artifact?serverId=${serverId}&os=linux&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER}`,
      { ...validHeaders, [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: '2' },
      503,
    );
  });
});

describe('command-based install-payload + static install-executable routes (real PostgreSQL)', () => {
  it('uses the allowlisted request origin across command mint, script fetch, and install payload', async () => {
    process.env.NODE_ENV = 'production';
    const canonical = 'https://origin.example.com';
    const proxyHost = 'proxy.example.com:8443';
    const proxy = `https://${proxyHost}`;
    const allowedOrigins = ` https://backup.example.com, ${proxy}/ `;
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    const mount = (serverUrl: string | null, resolvedHost?: string) => {
      const app = buildApp({ serverUrl, allowedOrigins, resolvedHost });
      app.route('/i', controlledNodeInstallCommandRoutes);
      return app;
    };
    const mint = (app: ReturnType<typeof buildApp>, delivery: ControlledNodeTicketDelivery = CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND) =>
      app.request('http://backend.example.com/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deskOf(userId), os: 'linux', arch: 'x64', delivery }),
      });
    const exchange = (app: ReturnType<typeof buildApp>, ticket: string) =>
      app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-host': 'unlisted.example.com' },
        body: `ticket=${encodeURIComponent(ticket)}`,
      });
    const viaProxy = mount(canonical, proxyHost);
    const minted = await mint(viaProxy);
    expect(minted.status).toBe(200);
    const body = await minted.json() as {
      ticket: string; installCode: string; installCommand: string; installScriptSha256: string;
    };
    const scriptPath = `/i/${body.installCode}`;
    expect(body.installCommand).toContain(`${proxy}${scriptPath}`);
    const script = await viaProxy.request(scriptPath);
    expect(script.status).toBe(200);
    const scriptBody = await script.text();
    expect(scriptBody).toContain(proxy);
    expect(sha256(scriptBody)).toBe(body.installScriptSha256);
    const payload = await exchange(viaProxy, body.ticket);
    expect(payload.status).toBe(200);
    expect(await payload.json()).toMatchObject({
      artifactUrl: expect.stringContaining(`${proxy}${CONTROLLED_NODE_INSTALL_EXECUTABLE_PATH}?`),
      enrollment: { serverUrl: proxy },
    });

    // An untrusted resolved host wins over the URL for this check and falls back to SERVER_URL.
    const untrusted = mount(canonical, 'unlisted.example.com');
    const untrustedMint = await mint(untrusted);
    expect(untrustedMint.status).toBe(200);
    expect(await untrustedMint.json()).toMatchObject({ installCommand: expect.stringContaining(`${canonical}/i/`) });
    const untrustedScript = await untrusted.request(`${proxy}${scriptPath}`);
    expect(untrustedScript.status).toBe(200);
    expect(await untrustedScript.text()).toContain(canonical);
    const untrustedPayload = await exchange(untrusted, body.ticket);
    expect(untrustedPayload.status).toBe(200);
    expect(await untrustedPayload.json()).toMatchObject({
      artifactUrl: expect.stringContaining(`${canonical}${CONTROLLED_NODE_INSTALL_EXECUTABLE_PATH}?`),
      enrollment: { serverUrl: canonical },
    });

    // Hono-only callers can use the request URL when no proxy middleware set a host.
    const direct = mount(canonical);
    expect(await (await direct.request(`${proxy}${scriptPath}`)).text()).toBe(scriptBody);
    const spoof = await direct.request(`https://unlisted.example.com${scriptPath}`, {
      headers: { host: 'unlisted.example.com', 'x-forwarded-host': proxyHost },
    });
    expect(await spoof.text()).toContain(canonical);

    const browserMint = await mint(viaProxy, CONTROLLED_NODE_TICKET_DELIVERY.BROWSER);
    expect(browserMint.status).toBe(200);
    const { ticket: browserTicket } = await browserMint.json() as { ticket: string };
    const browserDownload = await viaProxy.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${browserTicket}` },
    });
    expect(browserDownload.status).toBe(200);
    expect(decodeEnrollmentTrailer(Buffer.from(await browserDownload.arrayBuffer()))?.serverUrl).toBe(canonical);

    const missingCanonical = mount(null, proxyHost);
    expect((await mint(missingCanonical)).status).toBe(403);
    expect((await missingCanonical.request(scriptPath)).status).toBe(500);
    expect((await exchange(missingCanonical, body.ticket)).status).toBe(403);
  });

  it('exchanges a ticket for static artifact metadata + enrollment payload, serves unmodified bytes, and redeems cleanly', async () => {
    const { app, bytes, ticket, userId } = await abiTicketFixture(CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND);
    await db.execute('UPDATE users SET display_name = $1 WHERE id = $2', ['Test Desk Owner', userId]);

    const exchange = await app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `ticket=${encodeURIComponent(ticket.ticket)}&${CONTROLLED_NODE_ABI_PROFILE_FIELD}=${CONTROLLED_NODE_ABI_GLIBC217}`,
    });
    expect(exchange.status).toBe(200);
    expect(exchange.headers.get('cache-control')).toBe('private, no-store');
    expect(exchange.headers.get('referrer-policy')).toBe('no-referrer');

    const payload = await exchange.json() as ControlledNodeInstallPayloadResponse;
    expect(payload.abiProfile).toBe(CONTROLLED_NODE_ABI_GLIBC217);
    expect(payload.sha256).toBe(sha256(bytes));
    expect(payload.sizeBytes).toBe(bytes.length);
    expect(payload.artifactUrl).toContain(CONTROLLED_NODE_INSTALL_EXECUTABLE_PATH);

    const validatedBlob = validateEnrollmentPayload(payload.enrollment);
    expect(validatedBlob.ok).toBe(true);
    expect(payload.enrollment).toMatchObject({
      abiProfile: CONTROLLED_NODE_ABI_GLIBC217,
      ownerName: 'Test Desk Owner',
    });

    // Ticket consume counter incremented & audited once on install-payload.
    expect(await db.queryOne('SELECT consumed_count FROM controlled_node_enrollments_v2 WHERE id=$1', [ticket.ticketId])).toEqual({ consumed_count: 1 });
    const audit = await db.queryOne<{ action: string }>(
      `SELECT action FROM audit_log WHERE user_id=$1 AND action='enroll.v2.ticket.consume' ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
    expect(audit?.action).toBe('enroll.v2.ticket.consume');

    // Download static binary via minted HMAC-signed artifactUrl (stripping origin for Hono request).
    const artifactPath = new URL(payload.artifactUrl).pathname + new URL(payload.artifactUrl).search;
    const binRes = await app.request(artifactPath);
    expect(binRes.status).toBe(200);
    expect(binRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.ABI_PROFILE)).toBe(CONTROLLED_NODE_ABI_GLIBC217);
    expect(binRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(payload.sha256);
    expect(binRes.headers.get('accept-ranges')).toBe('none');
    const downloaded = Buffer.from(await binRes.arrayBuffer());
    expect(downloaded).toEqual(bytes);
    expect(decodeEnrollmentTrailer(downloaded)).toBeNull();

    // Enrollment payload from install-payload redeems cleanly into a controlled server.
    const nodeToken = hex(32);
    const redeemRes = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        installId: `stdin-${hex(8)}`,
        nodeTokenHash: sha256(nodeToken),
        hostname: 'stdin-host',
        os: 'linux',
        arch: 'x64',
        enrollToken: payload.enrollment.enrollToken,
        abiProfile: payload.enrollment.abiProfile,
      }),
    });
    expect(redeemRes.status).toBe(200);
    const redeemed = await redeemRes.json() as { serverId: string; nodeRole: string; abiProfile: string };
    expect(redeemed.nodeRole).toBe(NODE_ROLE.CONTROLLED);
    expect(redeemed.abiProfile).toBe(CONTROLLED_NODE_ABI_GLIBC217);
  });

  it('returns windowsAuthenticodeSignerSha256 and unpatched PE bytes on Windows install-payload', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2,
        os: 'win',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
      }),
    });
    expect(mint.status).toBe(200);
    const ticket = await mint.json() as { ticket: string; ticketId: string };

    const exchange = await app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: ticket.ticket }),
    });
    expect(exchange.status).toBe(200);
    const payload = await exchange.json() as ControlledNodeInstallPayloadResponse;
    expect(payload.windowsAuthenticodeSignerSha256).toBe('c'.repeat(64));
    expect(payload.sha256).toBe(sha256(FAKE_WINDOWS_SIGNED_PE));

    const artifactUrl = new URL(payload.artifactUrl);
    const binRes = await app.request(artifactUrl.pathname + artifactUrl.search);
    expect(binRes.status).toBe(200);
    const downloaded = Buffer.from(await binRes.arrayBuffer());
    expect(downloaded).toEqual(FAKE_WINDOWS_SIGNED_PE);
  });

  it('rejects tampered/missing/range install-executable requests and enforces ticket limits on install-payload', async () => {
    const { app, ticket } = await abiTicketFixture(CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND);
    // Range rejected before touching reservation.
    const rangeRes = await app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', range: 'bytes=0-10' },
      body: `ticket=${encodeURIComponent(ticket.ticket)}`,
    });
    expect(rangeRes.status).toBe(416);

    // Mismatched ABI profile fails closed without consuming a slot.
    const badAbi = await app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: ticket.ticket, abiProfile: 'bad-profile' }),
    });
    expect(badAbi.status).toBe(400);
    expect(await db.queryOne('SELECT consumed_count FROM controlled_node_enrollments_v2 WHERE id=$1', [ticket.ticketId])).toEqual({ consumed_count: 0 });

    // Missing or tampered token on install-executable fails closed with 401.
    expect((await app.request(CONTROLLED_NODE_INSTALL_EXECUTABLE_PATH)).status).toBe(401);
    const validExchange = await app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: ticket.ticket }),
    });
    const validPayload = await validExchange.json() as ControlledNodeInstallPayloadResponse;
    const tokenUrl = new URL(validPayload.artifactUrl);
    const origToken = tokenUrl.searchParams.get('token')!;
    const tampered = `${origToken.slice(0, -1)}${origToken.endsWith('A') ? 'B' : 'A'}`;
    expect((await app.request(`${tokenUrl.pathname}?token=${encodeURIComponent(tampered)}`)).status).toBe(401);
    expect((await app.request(tokenUrl.pathname + tokenUrl.search, { headers: { range: 'bytes=0-3' } })).status).toBe(416);

    // Revoked ticket is rejected cleanly by install-payload.
    await db.execute('UPDATE controlled_node_enrollments_v2 SET revoked_at = $1 WHERE id = $2', [Date.now(), ticket.ticketId]);
    const revokedExchange = await app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: ticket.ticket }),
    });
    expect(revokedExchange.status).toBe(401);
  });
});

describe('3-tier controlled-node artifact distribution (R2 -> GitHub -> Docker fallback, real PostgreSQL)', () => {
  const DIST_ENV_KEYS = [
    'USE_R2_ARTIFACT',
    'CONTROLLED_NODE_ARTIFACT_R2_BASE_URL',
    'CONTROLLED_NODE_ARTIFACT_R2_PREFIX',
    'CONTROLLED_NODE_ARTIFACT_GITHUB_REPO',
    'CONTROLLED_NODE_ARTIFACT_GITHUB_TAG',
    'CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL',
  ] as const;

  const withDistributionEnv = async (
    overrides: Partial<Record<typeof DIST_ENV_KEYS[number], string>>,
    fn: () => Promise<void>,
  ) => {
    const saved: Partial<Record<string, string | undefined>> = {};
    for (const k of DIST_ENV_KEYS) {
      saved[k] = process.env[k];
      if (overrides[k] === undefined) delete process.env[k];
      else process.env[k] = overrides[k];
    }
    try {
      await fn();
    } finally {
      for (const k of DIST_ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  };

  it('follows strict priority R2 -> GitHub Releases -> Docker built-in, preserves legacy 200 streaming, and fails closed on tampered manifest', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const mintEnroll = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
      }),
    });
    const enrollTicket = await mintEnroll.json() as { ticket: string };
    const enrollExchange = await app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: enrollTicket.ticket }),
    });
    const enrollPayload = await enrollExchange.json() as ControlledNodeInstallPayloadResponse;
    const nodeToken = hex(32);
    const redeemRes = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        installId: `dist-${hex(8)}`,
        nodeTokenHash: sha256(nodeToken),
        hostname: 'dist-host',
        os: 'linux',
        arch: 'x64',
        enrollToken: enrollPayload.enrollment.enrollToken,
      }),
    });
    expect(redeemRes.status).toBe(200);
    const { serverId } = await redeemRes.json() as { serverId: string };

    const linuxBytes = await readFile(join(exeDir, 'imcodes-node-linux'));
    const linuxSha = sha256(linuxBytes);
    const linuxNodeManifest = JSON.parse(await readFile(join(exeDir, 'imcodes-node-linux.manifest.json'), 'utf8')) as {
      build?: { version?: string };
    };
    const linuxVersion = linuxNodeManifest.build?.version ?? '2026.9.1';
    const manifestPath = join(exeDir, CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME);
    const manifestPayload = {
      schemaVersion: CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
      version: linuxVersion,
      generatedAt: new Date().toISOString(),
      artifacts: {
        'node:linux:x64': {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
          assetFilename: 'imcodes-node-linux',
          relativePath: 'imcodes-node-linux',
          sha256: linuxSha,
          sizeBytes: linuxBytes.length,
          version: linuxVersion,
          os: 'linux',
          arch: 'x64',
        },
      },
    };
    await writeFile(manifestPath, JSON.stringify(manifestPayload));
    setR2ManifestFetchForTests(async () => Response.json({ version: linuxVersion }));

    try {
      // Tier 1 (default): R2 base URL defaults to https://dl.im.codes with empty distribution env.
      await withDistributionEnv({}, async () => {
        const res = await app.request(
          `/api/enroll/v2/node-artifact?serverId=${encodeURIComponent(serverId)}&os=linux&arch=x64`,
          {
            headers: {
              Authorization: `Bearer ${nodeToken}`,
              [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
            },
          },
        );
        const expectedChannel = resolveArtifactChannel(linuxVersion);
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe(
          `https://dl.im.codes/${expectedChannel}/imcodes-node-linux?v=${linuxSha.slice(0, 16)}`,
        );
      });

      // Tier 1 drifted R2 manifest (R2 advanced ahead of bundled Docker version):
      // node-artifact falls back to Tier 3 direct origin stream, and install-payload mints origin install-executable token!
      setR2ManifestFetchForTests(async () => Response.json({
        ...manifestPayload, version: '2099.1.9999-dev.9999',
      }));
      await withDistributionEnv({}, async () => {
        const driftedRes = await app.request(
          `/api/enroll/v2/node-artifact?serverId=${encodeURIComponent(serverId)}&os=linux&arch=x64`,
          {
            headers: {
              Authorization: `Bearer ${nodeToken}`,
              [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
            },
          },
        );
        expect(driftedRes.status).toBe(200);
        expect(Buffer.from(await driftedRes.arrayBuffer())).toEqual(linuxBytes);

        const mintDrift = await app.request('/api/enroll/v2/ticket', {
          method: 'POST',
          headers: ticketHeaders(userId, o),
          body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
            version: 2,
            os: 'linux',
            arch: 'x64',
            delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
          }),
        });
        const driftTicket = await mintDrift.json() as { ticket: string };
        const driftExchange = await app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: driftTicket.ticket }),
        });
        expect(driftExchange.status).toBe(200);
        const driftPayload = await driftExchange.json() as ControlledNodeInstallPayloadResponse;
        expect(driftPayload.artifactUrl).toContain(CONTROLLED_NODE_INSTALL_EXECUTABLE_PATH);
      });

      // Restore matching R2 manifest for subsequent Tier 1 / Tier 2 checks.
      setR2ManifestFetchForTests(async () => new Response(JSON.stringify(manifestPayload), { status: 200 }));

      // Tier 2: GitHub configured, R2 explicitly disabled.
      await withDistributionEnv({
        USE_R2_ARTIFACT: 'false',
        CONTROLLED_NODE_ARTIFACT_GITHUB_REPO: 'im4codes/imcodes',
        CONTROLLED_NODE_ARTIFACT_GITHUB_TAG: 'controlled-node-v2026.9.1',
      }, async () => {
        const mint = await app.request('/api/enroll/v2/ticket', {
          method: 'POST',
          headers: ticketHeaders(userId, o),
          body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
            version: 2,
            os: 'linux',
            arch: 'x64',
            delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
          }),
        });
        const ticket = await mint.json() as { ticket: string };
        const exchange = await app.request(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: ticket.ticket }),
        });
        expect(exchange.status).toBe(200);
        const payload = await exchange.json() as ControlledNodeInstallPayloadResponse;
        expect(payload.artifactUrl).toBe(
          'https://github.com/im4codes/imcodes/releases/download/controlled-node-v2026.9.1/imcodes-node-linux',
        );

        expect(payload.fallbackArtifactUrls).toEqual([
          expect.stringContaining(CONTROLLED_NODE_INSTALL_EXECUTABLE_PATH + '?token='),
        ]);

        // Opt-in client receives 302 with origin metadata headers.
        const optInRes = await app.request(
          `/api/enroll/v2/node-artifact?serverId=${encodeURIComponent(serverId)}&os=linux&arch=x64`,
          {
            headers: {
              Authorization: `Bearer ${nodeToken}`,
              [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
            },
          },
        );
        expect(optInRes.status).toBe(302);
        expect(optInRes.headers.get('location')).toBe(
          'https://github.com/im4codes/imcodes/releases/download/controlled-node-v2026.9.1/imcodes-node-linux',
        );
        expect(optInRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(linuxSha);
        expect(optInRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SIZE_BYTES)).toBe(String(linuxBytes.length));
        expect(optInRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.FILENAME)).toBe('imcodes-node-linux');

        // Legacy client without opt-in header continues receiving 200 streamed bytes.
        const legacyRes = await app.request(
          `/api/enroll/v2/node-artifact?serverId=${encodeURIComponent(serverId)}&os=linux&arch=x64`,
          { headers: { Authorization: `Bearer ${nodeToken}` } },
        );
        expect(legacyRes.status).toBe(200);
        expect(Buffer.from(await legacyRes.arrayBuffer())).toEqual(linuxBytes);
      });

      // Tier 1 overrides Tier 2 when R2 is configured.
      await withDistributionEnv({
        CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: 'https://cdn.imcodes.example',
        CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'releases/v2026.9.1',
        CONTROLLED_NODE_ARTIFACT_GITHUB_REPO: 'im4codes/imcodes',
        CONTROLLED_NODE_ARTIFACT_GITHUB_TAG: 'controlled-node-v2026.9.1',
        CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL: 'https://mirror.example/prefix',
      }, async () => {
        const res = await app.request(
          `/api/enroll/v2/node-artifact?serverId=${encodeURIComponent(serverId)}&os=linux&arch=x64`,
          {
            headers: {
              Authorization: `Bearer ${nodeToken}`,
              [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
            },
          },
        );
        const expectedChannel = resolveArtifactChannel(linuxVersion);
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe(
          `https://cdn.imcodes.example/releases/v2026.9.1/${expectedChannel}/imcodes-node-linux?v=${linuxSha.slice(0, 16)}`,
        );

        const pageResponse = await app.request('/api/enroll/v2/bootstrap');
        const connectSrc = pageResponse.headers.get('content-security-policy')?.split(';')
          .map((directive) => directive.trim()).find((directive) => directive.startsWith('connect-src'));
        expect(connectSrc?.split(' ')).toEqual(expect.arrayContaining(["'self'", 'https://cdn.imcodes.example', 'https://mirror.example']));
        expect(connectSrc).not.toContain('/prefix');

        const mint = await app.request('/api/enroll/v2/ticket', {
          method: 'POST',
          headers: ticketHeaders(userId, o),
          body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, os: 'linux', arch: 'x64' }),
        });
        expect(mint.status).toBe(200);
        const single = await mint.json() as { ticket: string; ticketId: string };
        await db.execute('UPDATE controlled_node_enrollments_v2 SET max_consumes=1 WHERE id=$1', [single.ticketId]);

        const page = runBootstrapPage(await pageResponse.text(), { fragment: '#ticket=' + single.ticket });
        const exchange = page.requests[0]!;
        const exchangeInit = {
          method: exchange.method, headers: Object.fromEntries(exchange.requestHeaders), body: exchange.body,
        };
        const exchangeResponse = await app.request(exchange.url, exchangeInit);
        expect(exchangeResponse.status).toBe(200);
        const payloadText = await exchangeResponse.text();
        expect(payloadText).not.toContain(single.ticket);
        const payload = JSON.parse(payloadText) as ControlledNodeInstallPayloadResponse;
        expect(payload.filename).toBe('imcodes-node-linux');
        expect(payload.artifactUrl).toBe(res.headers.get('location'));
        expect(payload.fallbackArtifactUrls).toEqual([
          'https://mirror.example/prefix/im4codes/imcodes/releases/download/controlled-node-v2026.9.1/imcodes-node-linux',
          expect.stringContaining(CONTROLLED_NODE_INSTALL_EXECUTABLE_PATH + '?token='),
        ]);
        exchange.finish(200, payload);
        await vi.waitFor(() => expect(page.requests[1]?.url).toBe(payload.artifactUrl));
        page.requests[1]!.onerror?.();
        await vi.waitFor(() => expect(page.requests[2]?.url).toBe(payload.fallbackArtifactUrls![0]));
        page.requests[2]!.finish(503, null);
        await vi.waitFor(() => expect(page.requests[3]?.url).toContain(CONTROLLED_NODE_INSTALL_EXECUTABLE_PATH));
        const origin = await app.request(page.requests[3]!.url);
        expect(origin.status).toBe(200);
        const originBytes = await origin.arrayBuffer();
        expect(Buffer.from(originBytes)).toEqual(linuxBytes);
        page.requests[3]!.finish(200, originBytes);
        await vi.waitFor(() => expect(page.createdBlobs).toHaveLength(1));
        expect(decodeEnrollmentTrailer(Buffer.from(await page.createdBlobs[0]!.arrayBuffer()))).toEqual(payload.enrollment);
        expect((await app.request(exchange.url, exchangeInit)).status).toBe(401);
        expect(await db.queryOne('SELECT consumed_count FROM controlled_node_enrollments_v2 WHERE id=$1', [single.ticketId]))
          .toEqual({ consumed_count: 1 });
      });

      // Mismatched manifest entry fails closed to Docker built-in stream.
      await writeFile(manifestPath, JSON.stringify({
        schemaVersion: CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
        version: '2026.9.1',
        generatedAt: new Date().toISOString(),
        artifacts: {
          'node:linux:x64': {
            asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
            assetFilename: 'imcodes-node-linux',
            relativePath: 'imcodes-node-linux',
            sha256: 'f'.repeat(64),
            sizeBytes: linuxBytes.length,
            version: '2026.9.1',
          },
        },
      }));
      await withDistributionEnv({
        CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: 'https://cdn.imcodes.example',
      }, async () => {
        const res = await app.request(
          `/api/enroll/v2/node-artifact?serverId=${encodeURIComponent(serverId)}&os=linux&arch=x64`,
          {
            headers: {
              Authorization: `Bearer ${nodeToken}`,
              [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
            },
          },
        );
        expect(res.status).toBe(200);
        expect(Buffer.from(await res.arrayBuffer())).toEqual(linuxBytes);
      });
    } finally {
      setR2ManifestFetchForTests(null);
      invalidateR2ReleaseManifestCache();
      await rm(manifestPath, { force: true });
    }
  });
});

describe('Unlimited install_command migration & auto-assign target group (real PostgreSQL)', () => {
  beforeEach(async () => {
    await setControlledNodeTargetGroupRedeemReady(db, true);
  });

  afterEach(async () => {
    await setControlledNodeTargetGroupRedeemReady(db, false);
  });

  async function createTeamWithRole(teamId: string, ownerId: string, memberId: string, role: 'owner' | 'admin' | 'member') {
    const now = Date.now();
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at)
       VALUES ($1, $2, $3, 'free', $4) ON CONFLICT DO NOTHING`,
      [teamId, `Team ${teamId}`, ownerId, now],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at)
       VALUES ($1, $2, 'owner', $3) ON CONFLICT DO NOTHING`,
      [teamId, ownerId, now],
    );
    if (memberId !== ownerId) {
      await db.execute(
        `INSERT INTO team_members (team_id, user_id, role, joined_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
        [teamId, memberId, role, now + 1],
      );
    }
  }

  it('migration 135 backfills legacy install_command rows to NULL max_consumes idempotently without touching browser or remote_link', async () => {
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const now = Date.now();
    const ttlMs = CONTROLLED_NODE_TICKET_TTL_MS[CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND] ?? 60_000;
    const insertRow = async (delivery: string, maxConsumes: number | null, revokedAt: number | null = null) => {
      const row = await db.queryOne<{ id: string }>(
        `INSERT INTO controlled_node_enrollments_v2 (
           ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
           encrypted_code, consumed_count, max_consumes, ticket_expires_at,
           expires_at, reusable, created_at, delivery, install_code_hash,
           revoked_at, stable_remote_binding_team_key
         ) VALUES ($1, $2, $3, 'linux', 'x64', $4, 'enc', 0, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING id`,
        [
          sha256(hex(16)),
          sha256(hex(16)),
          userId,
          sha256(hex(32)),
          maxConsumes,
          now + ttlMs,
          delivery === CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK ? null : now + ttlMs,
          delivery !== CONTROLLED_NODE_TICKET_DELIVERY.BROWSER,
          now,
          delivery,
          delivery === CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND ? sha256(hex(16)) : null,
          revokedAt,
          delivery === CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK ? `legacy-${hex(8)}` : null,
        ],
      );
      return row!.id;
    };

    await db.execute('ALTER TABLE controlled_node_enrollments_v2 DISABLE TRIGGER trg_enrollments_v2_install_cmd_unlimited');
    const legacyCmd = await insertRow(CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND, 500);
    const revokedCmd = await insertRow(CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND, 500, now);
    const browser = await insertRow(CONTROLLED_NODE_TICKET_DELIVERY.BROWSER, 3);
    const remote = await insertRow(CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK, null);
    await db.execute('ALTER TABLE controlled_node_enrollments_v2 ENABLE TRIGGER trg_enrollments_v2_install_cmd_unlimited');

    const migration135 = await readFile(
      new URL('../src/db/migrations/135_controlled_node_unlimited_install_cmd_and_target_group.sql', import.meta.url),
      'utf8',
    );
    const replayStatements = splitSqlStatements(migration135);
    for (const stmt of replayStatements) await db.exec(stmt.raw);
    for (const stmt of replayStatements) await db.exec(stmt.raw);

    // Simulate an un-upgraded old replica still inserting max_consumes = 500 after migration 135:
    const oldReplicaCmd = await insertRow(CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND, 500);

    const rows = await db.query<{ id: string; max_consumes: number | null }>(
      `SELECT id, max_consumes FROM controlled_node_enrollments_v2 WHERE id = ANY($1::uuid[])`,
      [[legacyCmd, revokedCmd, browser, remote, oldReplicaCmd]],
    );
    const byId = new Map(rows.map((r) => [r.id, r.max_consumes]));
    expect(byId.get(legacyCmd)).toBeNull();
    expect(byId.get(revokedCmd)).toBeNull();
    expect(byId.get(oldReplicaCmd)).toBeNull();
    expect(byId.get(browser)).toBe(3);
    expect(byId.get(remote)).toBeNull();
  });

  it('validates teamId at mint (403 on missing/member team) and auto-assigns machine_groups on first redeem only across browser, remote_link, install_command', async () => {
    const app = buildApp();
    const ownerUser = `u_${hex(4)}`;
    const adminUser = `u_${hex(4)}`;
    const memberUser = `u_${hex(4)}`;
    await createUser(db, ownerUser);
    await createUser(db, adminUser);
    await createUser(db, memberUser);
    const ownerAuth = await owner(ownerUser);
    const adminAuth = await owner(adminUser);
    const memberAuth = await owner(memberUser);

    const teamId = `grp_${hex(6)}`;
    await createTeamWithRole(teamId, ownerUser, adminUser, 'admin');
    await createTeamWithRole(teamId, ownerUser, memberUser, 'member');

    // Non-existent team -> 403
    const missingTeam = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(ownerUser, ownerAuth),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: `missing_${hex(4)}`, os: 'linux', arch: 'x64' }),
    });
    expect(missingTeam.status).toBe(403);

    // Regular member cannot auto-assign group -> 403
    const forbiddenMember = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(memberUser, memberAuth),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId, os: 'linux', arch: 'x64' }),
    });
    expect(forbiddenMember.status).toBe(403);

    // Verify all 3 deliveries work for owner/admin and auto-assign on initial redeem only
    const deliveries = [
      { delivery: CONTROLLED_NODE_TICKET_DELIVERY.BROWSER, userId: ownerUser, auth: ownerAuth },
      { delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK, userId: adminUser, auth: adminAuth },
      { delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND, userId: ownerUser, auth: ownerAuth },
    ] as const;

    for (const item of deliveries) {
      const mint = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(item.userId, item.auth),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId, os: 'linux', arch: 'x64', delivery: item.delivery }),
      });
      expect(mint.status).toBe(200);
      const minted = await mint.json() as { ticket: string; ticketId: string; targetTeamId: string | null };
      expect(minted.targetTeamId).toBe(teamId);

      const dl = await app.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${minted.ticket}` },
      });
      expect(dl.status).toBe(200);
      const trailer = decodeEnrollmentTrailer(Buffer.from(await dl.arrayBuffer()))!;

      const redeemBody = {
        version: 2,
        installId: `inst-${item.delivery}-${hex(6)}`,
        nodeTokenHash: sha256(hex(32)),
        hostname: `host-${item.delivery}`,
        os: 'linux',
        arch: 'x64',
        enrollToken: trailer.enrollToken,
      };
      const redeemed = await app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(redeemBody),
      });
      expect(redeemed.status).toBe(200);
      const { serverId } = await redeemed.json() as { serverId: string };

      const membership = await db.queryOne<{ team_id: string }>(
        'SELECT team_id FROM machine_groups WHERE server_id = $1 AND team_id = $2',
        [serverId, teamId],
      );
      expect(membership).toEqual({ team_id: teamId });

      // Remove from machine_groups and replay idempotently: must NOT re-add
      await db.execute('DELETE FROM machine_groups WHERE server_id = $1 AND team_id = $2', [serverId, teamId]);
      const replay = await app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(redeemBody),
      });
      expect(replay.status).toBe(200);
      const afterReplay = await db.queryOne<{ team_id: string }>(
        'SELECT team_id FROM machine_groups WHERE server_id = $1 AND team_id = $2',
        [serverId, teamId],
      );
      expect(afterReplay).toBeNull();
    }

    // Omitting teamId leaves target_team_id NULL and does not assign any group
    const ungroupedMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(ownerUser, ownerAuth),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, os: 'linux', arch: 'x64' }),
    });
    expect(ungroupedMint.status).toBe(200);
    const ungrouped = await ungroupedMint.json() as { ticket: string; targetTeamId: string | null };
    expect(ungrouped.targetTeamId).toBeNull();
    const ungroupedDl = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ungrouped.ticket}` },
    });
    expect(ungroupedDl.status).toBe(200);
    const ungroupedTrailer = decodeEnrollmentTrailer(Buffer.from(await ungroupedDl.arrayBuffer()))!;
    const ungroupedRedeem = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        installId: `inst-ungrouped-${hex(6)}`,
        nodeTokenHash: sha256(hex(32)),
        hostname: 'host-ungrouped',
        os: 'linux',
        arch: 'x64',
        enrollToken: ungroupedTrailer.enrollToken,
      }),
    });
    expect(ungroupedRedeem.status).toBe(200);
    const { serverId: ungroupedServerId } = await ungroupedRedeem.json() as { serverId: string };
    expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1', [ungroupedServerId])).toBeNull();
  });

  it('redeems ungrouped cleanly when target team was deleted, caller lost role, or enterprise binding hook denies/errors', async () => {
    const app = buildApp();
    const ownerUser = `u_${hex(4)}`;
    const actorUser = `u_${hex(4)}`;
    await createUser(db, ownerUser);
    await createUser(db, actorUser);
    const actorAuth = await owner(actorUser);

    // Case A: actor demoted to 'member' after mint
    const teamDemoted = `grp_demote_${hex(4)}`;
    await createTeamWithRole(teamDemoted, ownerUser, actorUser, 'admin');
    const mintA = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(actorUser, actorAuth),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: teamDemoted, os: 'linux', arch: 'x64' }),
    });
    expect(mintA.status).toBe(200);
    const dlA = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${(await mintA.json() as { ticket: string }).ticket}` },
    });
    const trailerA = decodeEnrollmentTrailer(Buffer.from(await dlA.arrayBuffer()))!;
    await db.execute(
      `UPDATE team_members SET role = 'member' WHERE team_id = $1 AND user_id = $2`,
      [teamDemoted, actorUser],
    );
    const redeemA = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        installId: `inst-demote-${hex(6)}`,
        nodeTokenHash: sha256(hex(32)),
        hostname: 'host-demote',
        os: 'linux',
        arch: 'x64',
        enrollToken: trailerA.enrollToken,
      }),
    });
    expect(redeemA.status).toBe(200);
    const { serverId: srvA } = await redeemA.json() as { serverId: string };
    expect(await db.queryOne('SELECT id FROM servers WHERE id = $1', [srvA])).toEqual({ id: srvA });
    expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1', [srvA])).toBeNull();

    // Case B: enterprise applyMachineDeskBindingInTx denies (and throws SQL exception) inside SAVEPOINT
    const teamEnterprise = `grp_ee_${hex(4)}`;
    await createTeamWithRole(teamEnterprise, actorUser, actorUser, 'owner');
    const { __setLoadedEnterpriseServerPluginForTests } = await import('../src/enterprise-host.js');
    try {
      const mintB = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(actorUser, actorAuth),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: teamEnterprise, os: 'linux', arch: 'x64' }),
      });
      expect(mintB.status).toBe(200);
      const dlB = await app.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${(await mintB.json() as { ticket: string }).ticket}` },
      });
      expect(dlB.status).toBe(200);
      const trailerB = decodeEnrollmentTrailer(Buffer.from(await dlB.arrayBuffer()))!;

      // Mint ticket C before plugin starts denying/failing so we exercise redeem-time SAVEPOINT rollback
      const mintC = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(actorUser, actorAuth),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: teamEnterprise, os: 'linux', arch: 'x64' }),
      });
      expect(mintC.status).toBe(200);
      const dlC = await app.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${(await mintC.json() as { ticket: string }).ticket}` },
      });
      expect(dlC.status).toBe(200);
      const trailerC = decodeEnrollmentTrailer(Buffer.from(await dlC.arrayBuffer()))!;

      __setLoadedEnterpriseServerPluginForTests({
        name: 'test-deny-binding',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 99 },
        applyMachineDeskBindingInTx: async () => ({ allowed: false, status: 403, error: 'enterprise_quota_full' }),
      });
      const redeemB = await app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 2,
          installId: `inst-ee-deny-${hex(6)}`,
          nodeTokenHash: sha256(hex(32)),
          hostname: 'host-ee-deny',
          os: 'linux',
          arch: 'x64',
          enrollToken: trailerB.enrollToken,
        }),
      });
      expect(redeemB.status).toBe(200);
      const { serverId: srvB } = await redeemB.json() as { serverId: string };
      expect(await db.queryOne('SELECT id FROM servers WHERE id = $1', [srvB])).toEqual({ id: srvB });
      expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1', [srvB])).toBeNull();

      // Now simulate an exception inside plugin TX hook (tests PostgreSQL SAVEPOINT rollback isolation)
      __setLoadedEnterpriseServerPluginForTests({
        name: 'test-throw-binding',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 99 },
        applyMachineDeskBindingInTx: async (tx) => {
          // Cause a SQL error in the transaction to verify SAVEPOINT isolates it cleanly
          await tx.execute('SELECT * FROM nonexistent_table_for_savepoint_test');
          return { allowed: true };
        },
      });
      const redeemC = await app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 2,
          installId: `inst-ee-throw-${hex(6)}`,
          nodeTokenHash: sha256(hex(32)),
          hostname: 'host-ee-throw',
          os: 'linux',
          arch: 'x64',
          enrollToken: trailerC.enrollToken,
        }),
      });
      expect(redeemC.status).toBe(200);
      const { serverId: srvC } = await redeemC.json() as { serverId: string };
      expect(await db.queryOne('SELECT id FROM servers WHERE id = $1', [srvC])).toEqual({ id: srvC });
      expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1', [srvC])).toBeNull();
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
    }
  });

  it('isolates stable remote_link per group and preserves native ungrouped + deleted-group links when target groups are deleted in PG', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const teamA = `grp_a_${hex(4)}`;
    const teamB = `grp_b_${hex(4)}`;
    await createTeamWithRole(teamA, userId, userId, 'owner');
    await createTeamWithRole(teamB, userId, userId, 'owner');

    const mintRemote = async (teamId?: string) => {
      const res = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
          version: 2,
          os: 'linux',
          arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
          ...(teamId ? { teamId } : {}),
        }),
      });
      expect(res.status).toBe(200);
      return await res.json() as { ticket: string; ticketId: string; targetTeamId: string | null };
    };

    const nativeUngrouped = await mintRemote();
    const groupALink = await mintRemote(teamA);
    const groupBLink = await mintRemote(teamB);

    // Each scope has its own stable ticket
    expect(new Set([nativeUngrouped.ticketId, groupALink.ticketId, groupBLink.ticketId]).size).toBe(3);

    // Repeated/concurrent mints within same group reuse the same stable ticket
    const groupARepeat = await Promise.all([mintRemote(teamA), mintRemote(teamA)]);
    expect(groupARepeat.every((r) => r.ticketId === groupALink.ticketId && r.ticket === groupALink.ticket)).toBe(true);

    // Delete teamA and teamB while native ungrouped remote_link exists -> ON DELETE SET NULL must NOT collide in idx_enrollments_v2_stable_remote_binding
    await db.execute('DELETE FROM teams WHERE id = $1', [teamA]);
    await db.execute('DELETE FROM teams WHERE id = $1', [teamB]);

    const rowsAfterDelete = await db.query<{
      id: string;
      target_team_id: string | null;
      stable_remote_binding_team_key: string | null;
    }>(
      `SELECT id, target_team_id, stable_remote_binding_team_key
         FROM controlled_node_enrollments_v2
        WHERE id = ANY($1::uuid[])`,
      [[nativeUngrouped.ticketId, groupALink.ticketId, groupBLink.ticketId]],
    );
    const byId = new Map(rowsAfterDelete.map((r) => [r.id, r]));
    expect(byId.get(nativeUngrouped.ticketId)).toEqual({
      id: nativeUngrouped.ticketId,
      target_team_id: null,
      stable_remote_binding_team_key: null,
    });
    expect(byId.get(groupALink.ticketId)).toEqual({
      id: groupALink.ticketId,
      target_team_id: null,
      stable_remote_binding_team_key: teamA,
    });
    expect(byId.get(groupBLink.ticketId)).toEqual({
      id: groupBLink.ticketId,
      target_team_id: null,
      stable_remote_binding_team_key: teamB,
    });

    // Re-minting native ungrouped still returns the same original ungrouped link
    const nativeRepeat = await mintRemote();
    expect(nativeRepeat.ticketId).toBe(nativeUngrouped.ticketId);
    expect(nativeRepeat.ticket).toBe(nativeUngrouped.ticket);

    // Both native ungrouped AND deleted-group links still redeem cleanly ungrouped
    for (const [label, link] of [['native', nativeUngrouped], ['deleted-A', groupALink], ['deleted-B', groupBLink]] as const) {
      const dl = await app.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${link.ticket}` },
      });
      expect(dl.status).toBe(200);
      const trailer = decodeEnrollmentTrailer(Buffer.from(await dl.arrayBuffer()))!;
      const redeemed = await app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 2,
          installId: `inst-${label}-${hex(6)}`,
          nodeTokenHash: sha256(hex(32)),
          hostname: `host-${label}`,
          os: 'linux',
          arch: 'x64',
          enrollToken: trailer.enrollToken,
        }),
      });
      expect(redeemed.status).toBe(200);
      const { serverId } = await redeemed.json() as { serverId: string };
      expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1', [serverId])).toBeNull();
    }

    // Revoking ungrouped does not affect a newly created grouped remote_link
    const teamC = `grp_c_${hex(4)}`;
    await createTeamWithRole(teamC, userId, userId, 'owner');
    const groupCLink = await mintRemote(teamC);
    const revokeUngrouped = await app.request('/api/enroll/v2/ticket', {
      method: 'DELETE',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(revokeUngrouped.status).toBe(200);
    expect((await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${nativeUngrouped.ticket}` },
    })).status).toBe(401);
    expect((await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${groupCLink.ticket}` },
    })).status).toBe(200);

    // Revoking groupC only revokes groupC
    const revokeGroupC = await app.request('/api/enroll/v2/ticket', {
      method: 'DELETE',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        teamId: teamC,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(revokeGroupC.status).toBe(200);
    expect((await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${groupCLink.ticket}` },
    })).status).toBe(401);
  });

  it('keeps baseline 4-column ungrouped ON CONFLICT SQL working for rolling old replicas alongside grouped and deleted-group links', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const teamA = `grp_roll_a_${hex(4)}`;
    const teamB = `grp_roll_b_${hex(4)}`;
    await createTeamWithRole(teamA, userId, userId, 'owner');
    await createTeamWithRole(teamB, userId, userId, 'owner');

    // Create grouped links first, then delete teamA so a deleted-group row also exists.
    const mintGroup = async (teamId: string) => {
      const res = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
          version: 2,
          teamId,
          os: 'linux',
          arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        }),
      });
      expect(res.status).toBe(200);
      return await res.json() as { ticket: string; ticketId: string };
    };
    const linkA = await mintGroup(teamA);
    const linkB = await mintGroup(teamB);
    await db.execute('DELETE FROM teams WHERE id = $1', [teamA]);

    // Simulate an older replica executing the exact pre-135 4-column ungrouped ON CONFLICT INSERT.
    const oldTicket1 = hex(32);
    const { encryptBotConfig, decryptBotConfig } = await import('../src/security/crypto.js');
    const encCode1 = encryptBotConfig({ enrollCode: hex(32), codeHash: sha256(hex(32)), os: 'linux', arch: 'x64', serverUrl: 'http://localhost' }, TEST_ENCRYPTION_KEY);
    const encTicket1 = encryptBotConfig({ ticket: oldTicket1 }, TEST_ENCRYPTION_KEY);
    const legacySql = `
      INSERT INTO controlled_node_enrollments_v2
        (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
         encrypted_code, encrypted_ticket, delivery, consumed_count,
         max_consumes, ticket_expires_at, expires_at, reusable, created_at,
         host_server_id, install_code_hash, abi_profile, abi_variants)
      VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, $6, 'remote_link', 0, NULL, NULL, NULL, TRUE, $7, NULL, NULL, 'modern', '{}'::jsonb)
      ON CONFLICT (owner_user_id, os, arch, (COALESCE(host_server_id, '')))
        WHERE delivery = 'remote_link'
          AND revoked_at IS NULL
          AND encrypted_ticket IS NOT NULL
      DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id,
          abi_variants = controlled_node_enrollments_v2.abi_variants || EXCLUDED.abi_variants
      RETURNING id, ticket_hash, encrypted_ticket
    `;
    const firstOldInsert = await db.queryOne<{ id: string; ticket_hash: string; encrypted_ticket: string }>(
      legacySql,
      [sha256(oldTicket1), sha256(hex(32)), userId, sha256(FAKE_BINARY), encCode1, encTicket1, Date.now()],
    );
    expect(firstOldInsert?.id).toBeTruthy();
    expect(new Set([firstOldInsert!.id, linkA.ticketId, linkB.ticketId]).size).toBe(3);

    // Repeating baseline ON CONFLICT SQL or calling new ungrouped mint returns that exact row.
    const secondOldInsert = await db.queryOne<{ id: string; encrypted_ticket: string }>(
      legacySql,
      [sha256(hex(32)), sha256(hex(32)), userId, sha256(FAKE_BINARY), encCode1, encryptBotConfig({ ticket: hex(32) }, TEST_ENCRYPTION_KEY), Date.now()],
    );
    expect(secondOldInsert?.id).toBe(firstOldInsert!.id);
    expect(decryptBotConfig(secondOldInsert!.encrypted_ticket, TEST_ENCRYPTION_KEY).ticket).toBe(oldTicket1);

    const newUngrouped = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(newUngrouped.status).toBe(200);
    const newUngroupedBody = await newUngrouped.json() as { ticketId: string; ticket: string };
    expect(newUngroupedBody.ticketId).toBe(firstOldInsert!.id);
    expect(newUngroupedBody.ticket).toBe(oldTicket1);
  });

  it('normalizes empty/blank/null teamId as omitted and enforces enterprise authorization at mint', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const teamId = `grp_norm_${hex(4)}`;
    await createTeamWithRole(teamId, userId, userId, 'owner');

    for (const emptyValue of ['', '   ', '\t\n', null] as const) {
      for (const delivery of [
        CONTROLLED_NODE_TICKET_DELIVERY.BROWSER,
        CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
      ]) {
        const res = await app.request('/api/enroll/v2/ticket', {
          method: 'POST',
          headers: ticketHeaders(userId, o),
          body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, os: 'linux', arch: 'x64', delivery, teamId: emptyValue }),
        });
        expect(res.status).toBe(200);
        const body = await res.json() as { targetTeamId: string | null };
        expect(body.targetTeamId).toBeNull();
      }
      const rev = await app.request('/api/enroll/v2/ticket', {
        method: 'DELETE',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({
          version: 2,
          os: 'linux',
          arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
          teamId: emptyValue,
        }),
      });
      expect(rev.status).toBe(200);
      expect(await rev.json()).toEqual({ revoked: true });
    }

    // Enterprise preflight denies mint across all 3 deliveries without persisting rows
    const { __setLoadedEnterpriseServerPluginForTests } = await import('../src/enterprise-host.js');
    try {
      __setLoadedEnterpriseServerPluginForTests({
        name: 'test-mint-deny',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 99 },
        applyMachineDeskBindingInTx: async () => ({
          allowed: false,
          status: 403,
          error: 'enterprise_cross_tenant_binding_forbidden',
        }),
      });
      for (const delivery of [
        CONTROLLED_NODE_TICKET_DELIVERY.BROWSER,
        CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
      ]) {
        const beforeCount = await db.queryOne<{ n: string }>('SELECT COUNT(*)::text AS n FROM controlled_node_enrollments_v2 WHERE target_team_id = $1', [teamId]);
        const denied = await app.request('/api/enroll/v2/ticket', {
          method: 'POST',
          headers: ticketHeaders(userId, o),
          body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId, os: 'linux', arch: 'x64', delivery }),
        });
        expect(denied.status).toBe(403);
        expect(await denied.json()).toEqual({ error: 'enterprise_cross_tenant_binding_forbidden' });
        const afterCount = await db.queryOne<{ n: string }>('SELECT COUNT(*)::text AS n FROM controlled_node_enrollments_v2 WHERE target_team_id = $1', [teamId]);
        expect(afterCount?.n).toBe(beforeCount?.n);
      }
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
    }
  });

  it('allows browser and install_command to redeem ungrouped after group delete and serializes concurrent delete/demote vs redeem without deadlock', async () => {
    const { teamRoutes } = await import('../src/routes/team.js');
    const app = buildApp();
    const ownerUser = `u_${hex(4)}`;
    const adminUser = `u_${hex(4)}`;
    await createUser(db, ownerUser);
    await createUser(db, adminUser);
    const ownerAuth = await owner(ownerUser);
    const adminAuth = await owner(adminUser);

    // 1. Deleted group still allows browser and install_command to redeem ungrouped
    const deletedTeam = `grp_del_deliv_${hex(4)}`;
    await createTeamWithRole(deletedTeam, ownerUser, ownerUser, 'owner');
    for (const delivery of [CONTROLLED_NODE_TICKET_DELIVERY.BROWSER, CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND]) {
      const mint = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(ownerUser, ownerAuth),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: deletedTeam, os: 'linux', arch: 'x64', delivery }),
      });
      expect(mint.status).toBe(200);
      const { ticket } = await mint.json() as { ticket: string };
      const dl = await app.request('/api/enroll/v2/download', { headers: { authorization: `Bearer ${ticket}` } });
      expect(dl.status).toBe(200);
      const trailer = decodeEnrollmentTrailer(Buffer.from(await dl.arrayBuffer()))!;
      await db.execute('DELETE FROM teams WHERE id = $1', [deletedTeam]);
      const red = await app.request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 2,
          installId: `inst-del-${delivery}-${hex(6)}`,
          nodeTokenHash: sha256(hex(32)),
          hostname: `host-del-${delivery}`,
          os: 'linux',
          arch: 'x64',
          enrollToken: trailer.enrollToken,
        }),
      });
      expect(red.status).toBe(200);
      const { serverId } = await red.json() as { serverId: string };
      expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1', [serverId])).toBeNull();
      await createTeamWithRole(deletedTeam, ownerUser, ownerUser, 'owner');
    }

    // Helper wrapping a Database pool with a TX query/execute barrier across real connections
    const withBarrier = (inner: Database, predicate: (sql: string) => boolean) => {
      let markReached!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((r) => { markReached = r; });
      const gate = new Promise<void>((r) => { release = r; });
      let fired = false;
      const wrapTx = (tx: Database): Database => {
        const wrapped = Object.create(Object.getPrototypeOf(tx)) as Database;
        Object.assign(wrapped, tx, {
          query: tx.query.bind(tx),
          exec: tx.exec.bind(tx),
          close: tx.close.bind(tx),
          hasPool: tx.hasPool.bind(tx),
          isDedicatedConnection: tx.isDedicatedConnection.bind(tx),
          withConnection: tx.withConnection.bind(tx),
          transaction: async <T>(fn: (nested: Database) => Promise<T>) => fn(wrapTx(tx)),
          queryOne: async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
            const res = await tx.queryOne<T>(sql, params);
            if (!fired && predicate(sql)) {
              fired = true;
              markReached();
              await gate;
            }
            return res;
          },
          execute: async (sql: string, params?: unknown[]) => {
            const res = await tx.execute(sql, params);
            if (!fired && predicate(sql)) {
              fired = true;
              markReached();
              await gate;
            }
            return res;
          },
        });
        return wrapped;
      };
      const wrappedDb = Object.create(Object.getPrototypeOf(inner)) as Database;
      Object.assign(wrappedDb, inner, {
        query: inner.query.bind(inner),
        queryOne: inner.queryOne.bind(inner),
        execute: inner.execute.bind(inner),
        exec: inner.exec.bind(inner),
        close: inner.close.bind(inner),
        hasPool: inner.hasPool.bind(inner),
        isDedicatedConnection: inner.isDedicatedConnection.bind(inner),
        withConnection: inner.withConnection.bind(inner),
        transaction: async <T>(fn: (tx: Database) => Promise<T>) => inner.transaction((tx) => fn(wrapTx(tx))),
      });
      return { db: wrappedDb, reached, release };
    };
    const buildAppWith = (dbOverride: Database) => {
      const custom = new Hono();
      custom.use('*', async (c, next) => {
        (c as unknown as { env: Record<string, unknown> }).env = {
          DB: dbOverride,
          BOT_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
          JWT_SIGNING_KEY: 'unused',
          SERVER_URL: 'http://localhost',
          DATABASE_URL: 'unused',
          NODE_ENV: process.env.NODE_ENV,
        };
        await next();
      });
      custom.route('/api/enroll', createEnrollRoutes(artifactCatalog));
      custom.route('/api/team', teamRoutes);
      return custom;
    };

    // 2. Two-connection deadlock test: DELETE /api/team/:id grabs teams FOR UPDATE first,
    //    concurrent redeem waits cleanly on teams FOR KEY SHARE, delete finishes, redeem commits ungrouped.
    const raceDelTeam = `grp_racedel_${hex(4)}`;
    await createTeamWithRole(raceDelTeam, ownerUser, ownerUser, 'owner');
    const raceDelMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(ownerUser, ownerAuth),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: raceDelTeam, os: 'linux', arch: 'x64' }),
    });
    const raceDelDl = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${(await raceDelMint.json() as { ticket: string }).ticket}` },
    });
    const raceDelTrailer = decodeEnrollmentTrailer(Buffer.from(await raceDelDl.arrayBuffer()))!;

    const conn1 = createDatabase(process.env.TEST_DATABASE_URL!);
    const conn2 = createDatabase(process.env.TEST_DATABASE_URL!);
    try {
      const delBarrier = withBarrier(conn1, (sql) => sql.includes('SELECT id FROM teams WHERE id = $1 FOR UPDATE'));
      const delPromise = buildAppWith(delBarrier.db).request(`/api/team/${raceDelTeam}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${ownerAuth.accountToken}` },
      });
      await delBarrier.reached;

      const redeemPromise = buildAppWith(conn2).request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 2,
          installId: `inst-racedel-${hex(6)}`,
          nodeTokenHash: sha256(hex(32)),
          hostname: 'host-racedel',
          os: 'linux',
          arch: 'x64',
          enrollToken: raceDelTrailer.enrollToken,
        }),
      });
      await new Promise((r) => setTimeout(r, 80));
      delBarrier.release();

      const [delRes, redRes] = await Promise.all([delPromise, redeemPromise]);
      expect(delRes.status).toBe(200);
      expect(redRes.status).toBe(200);
      const { serverId } = await redRes.json() as { serverId: string };
      expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1', [serverId])).toBeNull();

      // 3. Reverse concurrency order + role demotion race:
      //    Redeem acquires teams -> team_members -> enrollments_v2 first and pauses before binding;
      //    concurrent PUT /role waits cleanly on team_members update without deadlock,
      //    redeem commits machine_groups while still admin, then PUT commits member demotion.
      const raceDemoteTeam = `grp_racedemote_${hex(4)}`;
      await createTeamWithRole(raceDemoteTeam, ownerUser, adminUser, 'admin');
      const raceDemoteMint = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(adminUser, adminAuth),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: raceDemoteTeam, os: 'linux', arch: 'x64' }),
      });
      const raceDemoteDl = await app.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${(await raceDemoteMint.json() as { ticket: string }).ticket}` },
      });
      const raceDemoteTrailer = decodeEnrollmentTrailer(Buffer.from(await raceDemoteDl.arrayBuffer()))!;

      const redeemBarrier = withBarrier(conn2, (sql) => sql.includes('INSERT INTO controlled_node_enrollment_installs'));
      const redeemFirst = buildAppWith(redeemBarrier.db).request('/api/enroll/v2/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 2,
          installId: `inst-racedemote-${hex(6)}`,
          nodeTokenHash: sha256(hex(32)),
          hostname: 'host-racedemote',
          os: 'linux',
          arch: 'x64',
          enrollToken: raceDemoteTrailer.enrollToken,
        }),
      });
      await redeemBarrier.reached;

      const demotePromise = buildAppWith(conn1).request(`/api/team/${raceDemoteTeam}/member/${adminUser}/role`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerAuth.accountToken}` },
        body: JSON.stringify({ role: 'member' }),
      });
      await new Promise((r) => setTimeout(r, 80));
      redeemBarrier.release();

      const [red2Res, dem2Res] = await Promise.all([redeemFirst, demotePromise]);
      expect(red2Res.status).toBe(200);
      expect(dem2Res.status).toBe(200);
      const { serverId: srvDemote } = await red2Res.json() as { serverId: string };
      expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1 AND team_id = $2', [srvDemote, raceDemoteTeam]))
        .toEqual({ team_id: raceDemoteTeam });
    } finally {
      await conn1.close();
      await conn2.close();
    }
  });

  it('lists owner remote-link metadata without bearers and lets issuer revoke deleted or demoted links by ticketId cleanly', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    const otherUser = `u_${hex(4)}`;
    const groupOwner = `u_${hex(4)}`;
    await createUser(db, userId);
    await createUser(db, otherUser);
    await createUser(db, groupOwner);
    const o = await owner(userId);
    const otherAuth = await owner(otherUser);

    const activeTeam = `grp_act_${hex(4)}`;
    const deletedTeam = `grp_del_${hex(4)}`;
    const demotedTeam = `grp_dem_${hex(4)}`;
    const removedTeam = `grp_rem_${hex(4)}`;
    await createTeamWithRole(activeTeam, userId, userId, 'owner');
    await createTeamWithRole(deletedTeam, userId, userId, 'owner');
    await createTeamWithRole(demotedTeam, groupOwner, userId, 'admin');
    await createTeamWithRole(removedTeam, groupOwner, userId, 'admin');

    const mintRemote = async (teamId?: string) => {
      const res = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
          version: 2,
          os: 'linux',
          arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
          ...(teamId ? { teamId } : {}),
        }),
      });
      expect(res.status).toBe(200);
      return await res.json() as { ticket: string; ticketId: string };
    };

    const ungrouped = await mintRemote();
    const activeLink = await mintRemote(activeTeam);
    const deletedLink = await mintRemote(deletedTeam);
    const demotedLink = await mintRemote(demotedTeam);
    const removedLink = await mintRemote(removedTeam);

    // Delete deletedTeam, demote userId on demotedTeam, and completely remove userId from removedTeam + rename team
    await db.execute('DELETE FROM teams WHERE id = $1', [deletedTeam]);
    await db.execute("UPDATE team_members SET role = 'member' WHERE team_id = $1 AND user_id = $2", [demotedTeam, userId]);
    await db.execute('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [removedTeam, userId]);
    await db.execute("UPDATE teams SET name = 'Secret Renamed Group' WHERE id = $1", [removedTeam]);

    const listRes = await app.request('/api/enroll/v2/tickets/remote-links', {
      headers: { authorization: `Bearer ${o.accountToken}` },
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    // Never expose any bearer secret, hash, or unauthorized live team metadata
    for (const secret of [ungrouped.ticket, activeLink.ticket, deletedLink.ticket, demotedLink.ticket, removedLink.ticket]) {
      expect(listText).not.toContain(secret);
    }
    expect(listText).not.toContain('encrypted_ticket');
    expect(listText).not.toContain('encrypted_group_ticket');
    expect(listText).not.toContain('Secret Renamed Group');
    expect(listText).not.toContain(removedTeam);
    expect(listText).not.toContain(demotedTeam);

    const { links } = JSON.parse(listText) as {
      links: Array<{ ticketId: string; teamStatus: string; targetTeamId: string | null; teamName: string | null }>;
    };
    const byId = new Map(links.map((l) => [l.ticketId, l]));
    expect(byId.get(ungrouped.ticketId)?.teamStatus).toBe('ungrouped');
    expect(byId.get(activeLink.ticketId)?.teamStatus).toBe('active');
    expect(byId.get(activeLink.ticketId)?.targetTeamId).toBe(activeTeam);
    expect(byId.get(deletedLink.ticketId)).toMatchObject({ teamStatus: 'deleted', targetTeamId: null, teamName: null });
    expect(byId.get(demotedLink.ticketId)).toMatchObject({ teamStatus: 'unauthorized', targetTeamId: null, teamName: null });
    expect(byId.get(removedLink.ticketId)).toMatchObject({ teamStatus: 'unauthorized', targetTeamId: null, teamName: null });

    // Before revocation, deleted-group link can still redeem ungrouped
    const dlDel = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${deletedLink.ticket}` },
    });
    expect(dlDel.status).toBe(200);
    const trDel = decodeEnrollmentTrailer(Buffer.from(await dlDel.arrayBuffer()))!;
    const redDel = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        installId: `inst-stale-red-${hex(6)}`,
        nodeTokenHash: sha256(hex(32)),
        hostname: 'host-stale-red',
        os: 'linux',
        arch: 'x64',
        enrollToken: trDel.enrollToken,
      }),
    });
    expect(redDel.status).toBe(200);
    const { serverId: srvDel } = await redDel.json() as { serverId: string };
    expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1', [srvDel])).toBeNull();

    // Another user cannot revoke issuer's stale link
    const foreignRevoke = await app.request('/api/enroll/v2/ticket', {
      method: 'DELETE',
      headers: ticketHeaders(otherUser, otherAuth),
      body: JSON.stringify({
        version: 2,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        ticketId: deletedLink.ticketId,
      }),
    });
    expect(foreignRevoke.status).toBe(200);
    expect(await foreignRevoke.json()).toEqual({ revoked: false });

    // Issuer revokes deletedLink and demotedLink by ticketId -> leaves ungrouped and activeLink intact!
    for (const staleId of [deletedLink.ticketId, demotedLink.ticketId]) {
      const rev = await app.request('/api/enroll/v2/ticket', {
        method: 'DELETE',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({
          version: 2,
          os: 'linux',
          arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
          ticketId: staleId,
        }),
      });
      expect(rev.status).toBe(200);
      expect(await rev.json()).toEqual({ revoked: true });
    }
    expect((await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${deletedLink.ticket}` },
    })).status).toBe(401);
    expect((await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${demotedLink.ticket}` },
    })).status).toBe(401);
    expect((await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ungrouped.ticket}` },
    })).status).toBe(200);
    expect((await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${activeLink.ticket}` },
    })).status).toBe(200);
  });

  it('prevents an old replica from redeeming a grouped ticket ungrouped and allows subsequent retry on a new replica', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const teamId = `grp_legacy_redeem_${hex(4)}`;
    await createTeamWithRole(teamId, userId, userId, 'owner');

    const mintRes = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId, os: 'linux', arch: 'x64' }),
    });
    expect(mintRes.status).toBe(200);
    const { ticket, ticketId } = await mintRes.json() as { ticket: string; ticketId: string };
    const dl = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${ticket}` },
    });
    expect(dl.status).toBe(200);
    const trailer = decodeEnrollmentTrailer(Buffer.from(await dl.arrayBuffer()))!;
    const installId = `inst-mixed-${hex(6)}`;
    const nodeTokenHash = sha256(hex(32));

    // Simulate old replica /v2/redeem TX: creates server + inserts controlled_node_enrollment_installs WITHOUT setting imcodes.enroll_v2_target_group_redeem
    const legacySrvId = hex(16);
    await expect(db.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO servers (id, user_id, name, token_hash, node_role, node_id, created_at)
         VALUES ($1, $2, 'legacy-box', $3, 'controlled', $4, $5)`,
        [legacySrvId, userId, nodeTokenHash, CONTROLLED_NODE_ID_MIN, Date.now()],
      );
      await tx.execute(
        `INSERT INTO controlled_node_enrollment_installs
           (enrollment_id, install_id, node_token_hash, redeemed_server_id, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [ticketId, installId, nodeTokenHash, legacySrvId, Date.now()],
      );
    })).rejects.toThrow(/controlled_node_target_group_redeem_unsupported_on_legacy_replica/);

    // Verify full rollback: server and install claim must NOT exist
    expect(await db.queryOne('SELECT id FROM servers WHERE id = $1', [legacySrvId])).toBeNull();
    expect(await db.queryOne('SELECT install_id FROM controlled_node_enrollment_installs WHERE enrollment_id = $1 AND install_id = $2', [ticketId, installId])).toBeNull();

    // Retry on a new replica with the exact same installId -> succeeds and binds machine_groups!
    const retryRes = await app.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        installId,
        nodeTokenHash,
        hostname: 'mixed-retry-host',
        os: 'linux',
        arch: 'x64',
        enrollToken: trailer.enrollToken,
      }),
    });
    expect(retryRes.status).toBe(200);
    const { serverId } = await retryRes.json() as { serverId: string };
    expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1 AND team_id = $2', [serverId, teamId]))
      .toEqual({ team_id: teamId });
  });

  it('serializes mint authorization + insert in one transaction so concurrent group delete or role demotion returns 403 and writes nothing', async () => {
    const { teamRoutes } = await import('../src/routes/team.js');
    const ownerUser = `u_${hex(4)}`;
    const adminUser = `u_${hex(4)}`;
    await createUser(db, ownerUser);
    await createUser(db, adminUser);
    const ownerAuth = await owner(ownerUser);
    const adminAuth = await owner(adminUser);

    const withBarrier = (inner: Database, predicate: (sql: string) => boolean) => {
      let markReached!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((r) => { markReached = r; });
      const gate = new Promise<void>((r) => { release = r; });
      let fired = false;
      const wrapTx = (tx: Database): Database => {
        const wrapped = Object.create(Object.getPrototypeOf(tx)) as Database;
        Object.assign(wrapped, tx, {
          query: tx.query.bind(tx),
          exec: tx.exec.bind(tx),
          close: tx.close.bind(tx),
          hasPool: tx.hasPool.bind(tx),
          isDedicatedConnection: tx.isDedicatedConnection.bind(tx),
          withConnection: tx.withConnection.bind(tx),
          transaction: async <T>(fn: (nested: Database) => Promise<T>) => fn(wrapTx(tx)),
          queryOne: async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
            const res = await tx.queryOne<T>(sql, params);
            if (!fired && predicate(sql)) {
              fired = true;
              markReached();
              await gate;
            }
            return res;
          },
          execute: async (sql: string, params?: unknown[]) => {
            const res = await tx.execute(sql, params);
            if (!fired && predicate(sql)) {
              fired = true;
              markReached();
              await gate;
            }
            return res;
          },
        });
        return wrapped;
      };
      const wrappedDb = Object.create(Object.getPrototypeOf(inner)) as Database;
      Object.assign(wrappedDb, inner, {
        query: inner.query.bind(inner),
        queryOne: inner.queryOne.bind(inner),
        execute: inner.execute.bind(inner),
        exec: inner.exec.bind(inner),
        close: inner.close.bind(inner),
        hasPool: inner.hasPool.bind(inner),
        isDedicatedConnection: inner.isDedicatedConnection.bind(inner),
        withConnection: inner.withConnection.bind(inner),
        transaction: async <T>(fn: (tx: Database) => Promise<T>) => inner.transaction((tx) => fn(wrapTx(tx))),
      });
      return { db: wrappedDb, reached, release };
    };
    const buildAppWith = (dbOverride: Database) => {
      const custom = new Hono();
      custom.use('*', async (c, next) => {
        (c as unknown as { env: Record<string, unknown> }).env = {
          DB: dbOverride,
          BOT_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
          JWT_SIGNING_KEY: 'unused',
          SERVER_URL: 'http://localhost',
          DATABASE_URL: 'unused',
          NODE_ENV: process.env.NODE_ENV,
        };
        await next();
      });
      custom.route('/api/enroll', createEnrollRoutes(artifactCatalog));
      custom.route('/api/team', teamRoutes);
      return custom;
    };

    const conn1 = createDatabase(process.env.TEST_DATABASE_URL!);
    const conn2 = createDatabase(process.env.TEST_DATABASE_URL!);
    try {
      // Case 1: Concurrent team delete right before mint commits -> clean 403 (never 500 FK failure)
      const raceDelTeam = `grp_mintdel_${hex(4)}`;
      await createTeamWithRole(raceDelTeam, ownerUser, ownerUser, 'owner');
      const delBarrier = withBarrier(conn1, (sql) => sql.includes('SELECT id FROM teams WHERE id = $1 FOR KEY SHARE'));
      const mintPromise1 = buildAppWith(delBarrier.db).request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(ownerUser, ownerAuth),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: raceDelTeam, os: 'linux', arch: 'x64' }),
      });
      // Actually block DELETE right after locking teams FOR UPDATE BEFORE releasing mint to run its TX!
      await delBarrier.reached;
      // Here mint already holds teams FOR KEY SHARE and inserts inside the SAME TX! Verify ticket was only written because team still existed,
      // then verify reverse ordering: DELETE locks teams FOR UPDATE first while concurrent mint waits on FOR KEY SHARE -> 403!
      delBarrier.release();
      expect((await mintPromise1).status).toBe(200);

      const raceDelTeam2 = `grp_mintdel2_${hex(4)}`;
      await createTeamWithRole(raceDelTeam2, ownerUser, ownerUser, 'owner');
      const delFirstBarrier = withBarrier(conn1, (sql) => sql.includes('SELECT id FROM teams WHERE id = $1 FOR UPDATE'));
      const delPromise = buildAppWith(delFirstBarrier.db).request(`/api/team/${raceDelTeam2}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${ownerAuth.accountToken}` },
      });
      await delFirstBarrier.reached;
      const mintRace = buildAppWith(conn2).request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(ownerUser, ownerAuth),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: raceDelTeam2, os: 'linux', arch: 'x64' }),
      });
      await new Promise((r) => setTimeout(r, 80));
      delFirstBarrier.release();
      const [delRes, mintRes] = await Promise.all([delPromise, mintRace]);
      expect(delRes.status).toBe(200);
      expect(mintRes.status).toBe(403);
      expect(await db.queryOne('SELECT id FROM controlled_node_enrollments_v2 WHERE owner_user_id = $1 AND target_team_id = $2', [ownerUser, raceDelTeam2])).toBeNull();

      // Case 2: Concurrent admin -> member demotion pauses right after UPDATE team_members while concurrent mint waits -> 403 and zero rows
      const raceDemTeam = `grp_mintdem_${hex(4)}`;
      await createTeamWithRole(raceDemTeam, ownerUser, adminUser, 'admin');
      const demoteBarrier = withBarrier(conn1, (sql) => sql.includes('UPDATE team_members SET role = $1'));
      const demotePromise = buildAppWith(demoteBarrier.db).request(`/api/team/${raceDemTeam}/member/${adminUser}/role`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerAuth.accountToken}` },
        body: JSON.stringify({ role: 'member' }),
      });
      await demoteBarrier.reached;
      const mintDemRace = buildAppWith(conn2).request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(adminUser, adminAuth),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: raceDemTeam, os: 'linux', arch: 'x64' }),
      });
      await new Promise((r) => setTimeout(r, 80));
      demoteBarrier.release();
      const [demRes, mintDemRes] = await Promise.all([demotePromise, mintDemRace]);
      expect(demRes.status).toBe(200);
      expect(mintDemRes.status).toBe(403);
      expect(await db.queryOne('SELECT id FROM controlled_node_enrollments_v2 WHERE owner_user_id = $1 AND target_team_id = $2', [adminUser, raceDemTeam])).toBeNull();
    } finally {
      await conn1.close();
      await conn2.close();
    }
  });
});

describe('Controlled-node grouped rollout readiness & single-entry mixed-replica gate (real PostgreSQL)', () => {
  beforeEach(async () => {
    await db.execute(
      'UPDATE controlled_node_rollout_state SET target_group_redeem_ready = FALSE, updated_at = 0 WHERE id = 1',
    );
  });

  afterEach(async () => {
    await db.execute(
      'UPDATE controlled_node_rollout_state SET target_group_redeem_ready = FALSE, updated_at = 0 WHERE id = 1',
    );
  });

  function buildLegacyReplicaApp(database: Database): Hono {
    const legacy = new Hono();
    // Simulate pre-135 replica: no teamId support on /v2/ticket (.strict()), legacy 500 max_consumes on install_command,
    // and /v2/redeem inserts server + controlled_node_enrollment_installs WITHOUT setting imcodes.enroll_v2_target_group_redeem.
    legacy.get('/api/enroll/v2/availability', (c) => c.json({
      available: ['linux'],
      artifacts: [{
        os: 'linux',
        arch: 'x64',
        filename: 'imcodes-node-linux',
        sizeBytes: FAKE_BINARY.length,
        sha256: sha256(FAKE_BINARY),
      }],
    }));
    legacy.post('/api/enroll/v2/ticket', async (c) => {
      const userId = c.req.header(EXPECTED_USER_ID_HEADER) ?? '';
      const rawBody = await c.req.json().catch(() => null) as Record<string, unknown> | null;
      if (!rawBody || 'teamId' in rawBody) return c.json({ error: 'invalid_body' }, 400);
      const delivery = typeof rawBody.delivery === 'string' ? rawBody.delivery : CONTROLLED_NODE_TICKET_DELIVERY.BROWSER;
      const ticket = hex(32);
      const code = hex(16);
      const ticketHash = sha256(ticket);
      const codeHash = sha256(code);
      const maxConsumes = delivery === CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK
        ? null
        : delivery === CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND
          ? 500
          : 3;
      const now = Date.now();
      const row = await database.queryOne<{ id: string }>(
        `INSERT INTO controlled_node_enrollments_v2
           (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
            encrypted_code, encrypted_ticket, delivery, consumed_count, max_consumes,
            ticket_expires_at, expires_at, reusable, created_at, abi_profile, abi_variants)
         VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, $6, $7, 0, $8, $9, NULL, TRUE, $10, 'modern', '{}'::jsonb)
         RETURNING id`,
        [
          ticketHash,
          codeHash,
          userId,
          sha256(FAKE_BINARY),
          encryptBotConfig(
            { enrollCode: code, codeHash, os: 'linux', arch: 'x64', serverUrl: 'https://enroll.example.test' },
            TEST_ENCRYPTION_KEY,
          ),
          delivery === CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK ? encryptBotConfig({ ticket }, TEST_ENCRYPTION_KEY) : null,
          delivery,
          maxConsumes,
          delivery === CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK ? null : now + 3600_000,
          now,
        ],
      );
      return c.json({ ticketId: row!.id, ticket, version: 2, expiresAt: delivery === CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK ? null : now + 3600_000 });
    });
    legacy.get('/api/enroll/v2/download', async (c) => {
      const auth = c.req.header('authorization') ?? '';
      const rawTicket = auth.replace(/^Bearer\s+/i, '');
      const row = await database.queryOne<{ id: string; encrypted_code: string }>(
        `SELECT id, encrypted_code FROM controlled_node_enrollments_v2 WHERE ticket_hash = $1 AND revoked_at IS NULL`,
        [sha256(rawTicket)],
      );
      if (!row) return c.json({ error: 'invalid_or_expired_ticket' }, 401);
      const { code } = decryptBotConfig(row.encrypted_code, TEST_ENCRYPTION_KEY);
      const blob = encodeEnrollmentTrailer({
        v: 2,
        enrollToken: code,
        serverUrl: 'https://enroll.example.test',
        ownerName: 'legacy',
      });
      return new Response(Buffer.concat([FAKE_BINARY, blob]), { status: 200 });
    });
    legacy.post('/api/enroll/v2/redeem', async (c) => {
      const body = await c.req.json() as {
        installId: string;
        nodeTokenHash: string;
        hostname: string;
        enrollToken: string;
      };
      const row = await database.queryOne<{ id: string; owner_user_id: string }>(
        `SELECT id, owner_user_id FROM controlled_node_enrollments_v2 WHERE code_hash = $1 AND revoked_at IS NULL`,
        [sha256(body.enrollToken)],
      );
      if (!row) return c.json({ error: 'invalid_or_expired_token' }, 401);
      try {
        const result = await database.transaction(async (tx) => {
          const serverId = hex(16);
          const nodeId = await insertControlledServerWithNodeId(tx, {
            serverId,
            userId: row.owner_user_id,
            teamId: null,
            tokenHash: body.nodeTokenHash,
            displayName: body.hostname,
            refName: null,
            os: 'linux',
            arch: 'x64',
            hostServerId: null,
            createdAt: Date.now(),
          });
          // Intentional pre-135 omission: does NOT set imcodes.enroll_v2_target_group_redeem = 'on'
          await tx.execute(
            `INSERT INTO controlled_node_enrollment_installs
               (enrollment_id, install_id, node_token_hash, redeemed_server_id, created_at)
             VALUES ($1, $2, $3, $4, $5)`,
            [row.id, body.installId, body.nodeTokenHash, serverId, Date.now()],
          );
          return { serverId, nodeId };
        });
        return c.json({
          nodeRole: NODE_ROLE.CONTROLLED,
          serverId: result.serverId,
          nodeId: result.nodeId,
          refName: body.hostname,
          displayName: body.hostname,
        });
      } catch {
        return c.json({ error: 'internal_error' }, 500);
      }
    });
    return legacy;
  }

  it('keeps grouped minting fail-closed through single entry until all redeem replicas upgrade, while ungrouped installs succeed on mixed replicas', async () => {
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const teamId = `grp_rollout_${hex(4)}`;
    const now = Date.now();
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'free', $4)`,
      [teamId, 'Rollout Team', userId, now],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)`,
      [teamId, userId, now],
    );

    const oldReplica = buildLegacyReplicaApp(db);
    // Stage A multi-replica rolling opt-out: new replicas during Stage A set CONTROLLED_NODE_TARGET_GROUP_ENABLED=false
    // while pre-135 replicas still handle redeem traffic.
    const stageAReplicaA = buildApp({
      serverUrl: 'https://enroll.example.test',
      controlledNodeTargetGroupEnabled: 'false',
    });
    const newReplicaA = buildApp({ serverUrl: 'https://enroll.example.test' });
    const newReplicaB = buildApp({ serverUrl: 'https://enroll.example.test' });
    expect(initialTargetGroupReadyOnMigration).toBe(false);

    let activePool: Hono[] = [oldReplica, stageAReplicaA];
    let rr = 0;
    const singleEntryFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const target = activePool[rr++ % activePool.length]!;
      const req = new Request(url, init);
      const res = await target.request(new URL(url).pathname + new URL(url).search, {
        method: req.method,
        headers: req.headers,
        body: req.method !== 'GET' && req.method !== 'HEAD' ? await req.arrayBuffer() : undefined,
      });
      // Preserve response.url equal to origin path so redeemEnrollmentV2 origin check validates single ingress.
      Object.defineProperty(res, 'url', { value: url });
      return res;
    };

    // Stage A (multi-replica opt-out with CONTROLLED_NODE_TARGET_GROUP_ENABLED=false across mixed [oldReplica, stageAReplicaA]):
    const stageAAvailNew = await stageAReplicaA.request('/api/enroll/v2/availability', {
      headers: { authorization: `Bearer ${o.accountToken}` },
    });
    expect(stageAAvailNew.status).toBe(200);
    expect((await stageAAvailNew.json() as { targetGroupReady: boolean }).targetGroupReady).toBe(false);

    // Every replica behind single ingress refuses grouped minting during Stage A (zero chance of 500 on redeem!)
    const blockedNew = await stageAReplicaA.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId, os: 'linux', arch: 'x64' }),
    });
    expect(blockedNew.status).toBe(503);
    expect(await blockedNew.json()).toEqual({ error: CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_PENDING });

    const blockedOld = await oldReplica.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId, os: 'linux', arch: 'x64' }),
    });
    expect(blockedOld.status).toBe(400);
    expect(await db.queryOne('SELECT id FROM controlled_node_enrollments_v2 WHERE owner_user_id = $1 AND target_team_id IS NOT NULL', [userId])).toBeNull();

    // Ungrouped installs work seamlessly across round-robin mixed ingress [oldReplica, stageAReplicaA]:
    // 1. Mint on oldReplica (legacy max_consumes=500) -> trigger normalizes max_consumes=NULL; redeem on BOTH replicas via redeemEnrollmentV2!
    const oldCmdMint = await oldReplica.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, os: 'linux', arch: 'x64', delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND }),
    });
    expect(oldCmdMint.status).toBe(200);
    const { ticket: cmdTicket, ticketId: cmdTicketId } = await oldCmdMint.json() as { ticket: string; ticketId: string };
    expect(await db.queryOne('SELECT max_consumes FROM controlled_node_enrollments_v2 WHERE id = $1', [cmdTicketId])).toEqual({ max_consumes: null });

    const cmdDl = await stageAReplicaA.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${cmdTicket}` },
    });
    expect(cmdDl.status).toBe(200);
    const cmdBlob = decodeEnrollmentTrailer(Buffer.from(await cmdDl.arrayBuffer()))!;
    const stageABlob = { ...cmdBlob, serverUrl: 'https://enroll.example.test' };

    // Drive 4 round-robin redemptions through singleEntryFetch hitting alternating oldReplica & stageAReplicaA!
    rr = 0;
    for (let i = 0; i < 4; i++) {
      const nodeToken = hex(32);
      const cred = await redeemEnrollmentV2(
        stageABlob,
        { installId: `stagea-rr-${i}-${hex(4)}`, nodeToken, nodeTokenHash: sha256(nodeToken) },
        singleEntryFetch,
      );
      expect(isControlledNodeId(cred.nodeId)).toBe(true);
      expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1', [cred.serverId])).toBeNull();
    }

    // Default single-node / standard deployment (CONTROLLED_NODE_TARGET_GROUP_ENABLED unset while
    // migration 135 row is still untouched updated_at=0) works out of the box without setting any env or flipping DB.
    const adminUserId = `adm_${hex(4)}`;
    await createUser(db, adminUserId);
    await db.execute('UPDATE users SET is_admin = TRUE WHERE id = $1', [adminUserId]);
    const adminAuth = await owner(adminUserId);

    const defaultSingleReplicaApp = buildApp({
      serverUrl: 'https://enroll.example.test',
    });
    const explicitSingleReplicaApp = buildApp({
      serverUrl: 'https://enroll.example.test',
      controlledNodeTargetGroupEnabled: 'true',
    });
    const singleReplicaTeam = `grp_single_${hex(4)}`;
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'free', $4)`,
      [singleReplicaTeam, 'Single Replica Team', userId, now],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)`,
      [singleReplicaTeam, userId, now],
    );
    expect((await (await defaultSingleReplicaApp.request('/api/enroll/v2/availability', {
      headers: { authorization: `Bearer ${o.accountToken}` },
    })).json() as { targetGroupReady: boolean }).targetGroupReady).toBe(true);
    const singleMint = await defaultSingleReplicaApp.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: singleReplicaTeam, os: 'linux', arch: 'x64' }),
    });
    expect(singleMint.status).toBe(200);
    // Clean up single-replica test row before Stage B promotion test begins.
    await db.execute('DELETE FROM controlled_node_enrollments_v2 WHERE owner_user_id = $1', [userId]);

    // Stage B: All replicas upgraded [newReplicaA, newReplicaB], promoted through the real HTTP admin rollout endpoint
    // (never via a direct test setter). Non-admin users are rejected with 403.
    activePool = [newReplicaA, newReplicaB];
    const nonAdminPromote = await singleEntryFetch('https://enroll.example.test/api/admin/rollout/controlled-node-target-group', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${o.accountToken}` },
      body: JSON.stringify({ ready: true }),
    });
    expect(nonAdminPromote.status).toBe(403);

    const adminPromote = await singleEntryFetch('https://enroll.example.test/api/admin/rollout/controlled-node-target-group', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminAuth.accountToken}` },
      body: JSON.stringify({ ready: true }),
    });
    expect(adminPromote.status).toBe(200);
    expect(await adminPromote.json()).toMatchObject({
      ok: true,
      targetGroupRedeemReady: true,
      effectiveReady: true,
      revokedGroupedTickets: 0,
    });

    const stageBAvail = await singleEntryFetch('https://enroll.example.test/api/enroll/v2/availability', {
      headers: { authorization: `Bearer ${o.accountToken}` },
    });
    expect(stageBAvail.status).toBe(200);
    expect((await stageBAvail.json() as { targetGroupReady: boolean }).targetGroupReady).toBe(true);

    const groupedMint = await singleEntryFetch('https://enroll.example.test/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2,
        teamId,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND,
      }),
    });
    expect(groupedMint.status).toBe(200);
    const { ticket: groupedTicket } = await groupedMint.json() as { ticket: string };
    const groupedDl = await singleEntryFetch('https://enroll.example.test/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${groupedTicket}` },
    });
    expect(groupedDl.status).toBe(200);
    const groupedBlob = { ...decodeEnrollmentTrailer(Buffer.from(await groupedDl.arrayBuffer()))!, serverUrl: 'https://enroll.example.test' };

    // Round-robin grouped redemption across both upgraded replicas binds machine_groups deterministically
    for (let i = 0; i < 4; i++) {
      const nodeToken = hex(32);
      const cred = await redeemEnrollmentV2(
        groupedBlob,
        { installId: `stageb-rr-${i}-${hex(4)}`, nodeToken, nodeTokenHash: sha256(nodeToken) },
        singleEntryFetch,
      );
      expect(await db.queryOne('SELECT team_id FROM machine_groups WHERE server_id = $1 AND team_id = $2', [cred.serverId, teamId]))
        .toEqual({ team_id: teamId });
    }

    // Kill-switch env flag ('false' and '0') disables grouped minting cleanly even while DB rollout flag stays true
    for (const disabledVal of ['false', '0']) {
      const killSwitchApp = buildApp({
        serverUrl: 'https://enroll.example.test',
        controlledNodeTargetGroupEnabled: disabledVal,
      });
      expect((await (await killSwitchApp.request('/api/enroll/v2/availability', {
        headers: { authorization: `Bearer ${o.accountToken}` },
      })).json() as { targetGroupReady: boolean }).targetGroupReady).toBe(false);
      const killMint = await killSwitchApp.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId, os: 'linux', arch: 'x64' }),
      });
      expect(killMint.status).toBe(503);
      expect(await killMint.json()).toEqual({ error: CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_PENDING });
    }

    // Pre-rollback: disable rollout AND revoke already-issued grouped tickets before re-introducing oldReplica.
    const rollbackRes = await singleEntryFetch('https://enroll.example.test/api/admin/rollout/controlled-node-target-group', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminAuth.accountToken}` },
      body: JSON.stringify({ ready: false, revokeGroupedTickets: true }),
    });
    expect(rollbackRes.status).toBe(200);
    expect(await rollbackRes.json()).toMatchObject({
      ok: true,
      targetGroupRedeemReady: false,
      effectiveReady: false,
      activeGroupedTickets: 0,
      revokedGroupedTickets: 1,
    });
    // Explicit rollback persists updated_at > 0 so BOTH unset-env and env='true' instances stay closed.
    for (const appAfterRollback of [defaultSingleReplicaApp, explicitSingleReplicaApp]) {
      expect((await (await appAfterRollback.request('/api/enroll/v2/availability', {
        headers: { authorization: `Bearer ${o.accountToken}` },
      })).json() as { targetGroupReady: boolean }).targetGroupReady).toBe(false);
      const postRollbackMint = await appAfterRollback.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId: singleReplicaTeam, os: 'linux', arch: 'x64' }),
      });
      expect(postRollbackMint.status).toBe(503);
    }
    // Previously issued grouped ticket now cleanly fails closed with 401 on oldReplica instead of 500 trigger crash.
    const oldPostRollbackRedeem = await oldReplica.request('/api/enroll/v2/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        enrollToken: groupedBlob.enrollToken,
        installId: `post-rollback-${hex(4)}`,
        nodeTokenHash: sha256(hex(32)),
        hostname: 'rollback-host',
        os: 'linux',
        arch: 'x64',
      }),
    });
    expect(oldPostRollbackRedeem.status).toBe(401);

    // Ops CLI parity: migrate-cli target-group-rollout enable restores Stage B cleanly.
    const cliExit = await runMigrateCli(['target-group-rollout', 'enable', '--json'], {
      ...process.env,
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
    });
    expect(cliExit).toBe(0);
    const cliCheck = await singleEntryFetch('https://enroll.example.test/api/admin/rollout/controlled-node-target-group', {
      headers: { authorization: `Bearer ${adminAuth.accountToken}` },
    });
    expect(cliCheck.status).toBe(200);
    expect(await cliCheck.json()).toMatchObject({ targetGroupRedeemReady: true, effectiveReady: true });

    // --if-uninitialized unlocks untouched migration row (updated_at = 0) and respects explicit rollback (updated_at > 0).
    await db.execute(
      'UPDATE controlled_node_rollout_state SET target_group_redeem_ready = FALSE, updated_at = 0 WHERE id = 1',
    );
    const uninitEnableExit = await runMigrateCli(['target-group-rollout', 'enable', '--if-uninitialized', '--json'], {
      ...process.env,
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
    });
    expect(uninitEnableExit).toBe(0);
    const afterUninitEnable = await db.queryOne<{ target_group_redeem_ready: boolean; updated_at: number | string }>(
      'SELECT target_group_redeem_ready, updated_at FROM controlled_node_rollout_state WHERE id = 1',
    );
    expect(afterUninitEnable?.target_group_redeem_ready).toBe(true);
    expect(Number(afterUninitEnable?.updated_at ?? 0)).toBeGreaterThan(0);

    const disableExit = await runMigrateCli(['target-group-rollout', 'disable', '--json'], {
      ...process.env,
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
    });
    expect(disableExit).toBe(0);
    const guardedEnableExit = await runMigrateCli(['target-group-rollout', 'enable', '--if-uninitialized', '--json'], {
      ...process.env,
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
    });
    expect(guardedEnableExit).toBe(0);
    const afterGuardedEnable = await db.queryOne<{ target_group_redeem_ready: boolean }>(
      'SELECT target_group_redeem_ready FROM controlled_node_rollout_state WHERE id = 1',
    );
    expect(afterGuardedEnable?.target_group_redeem_ready).toBe(false);

    const invalidDisableExit = await runMigrateCli(['target-group-rollout', 'disable', '--if-uninitialized'], {
      ...process.env,
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
    });
    expect(invalidDisableExit).toBe(1);
  });

  it('recovers INVALID concurrent indexes from an interrupted migration 135 retry so grouped remote_link ON CONFLICT succeeds', async () => {
    const app = buildApp({ controlledNodeTargetGroupEnabled: 'true' });
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const teamId = `grp_idx_recover_${hex(4)}`;
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'free', $4)`,
      [teamId, 'Idx Recovery Team', userId, Date.now()],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)`,
      [teamId, userId, Date.now()],
    );

    // Drop target indexes and leave idx_enrollments_v2_stable_remote_group_binding genuinely INVALID (indisvalid=false)
    // via a failed CREATE UNIQUE INDEX CONCURRENTLY over two colliding rows, then delete the colliding duplicate.
    await db.exec('DROP INDEX IF EXISTS idx_enrollments_v2_stable_remote_group_binding');
    await db.exec('DROP INDEX IF EXISTS idx_enrollments_v2_target_team_id');

    const dupIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const r = await db.queryOne<{ id: string }>(
        `INSERT INTO controlled_node_enrollments_v2
           (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
            encrypted_code, encrypted_ticket, encrypted_group_ticket, delivery,
            consumed_count, max_consumes, ticket_expires_at, expires_at, reusable,
            created_at, abi_profile, abi_variants, target_team_id, stable_remote_binding_team_key)
         VALUES ($1, $2, $3, 'linux', 'x64', $4, 'enc', NULL, 'grp-enc', 'remote_link',
                 0, NULL, NULL, NULL, TRUE, $5, 'modern', '{}'::jsonb, $6, $7)
         RETURNING id`,
        [sha256(hex(16)), sha256(hex(16)), userId, sha256(FAKE_BINARY), Date.now(), teamId, teamId],
      );
      dupIds.push(r!.id);
    }
    await expect(db.exec(
      `CREATE UNIQUE INDEX CONCURRENTLY idx_enrollments_v2_stable_remote_group_binding
         ON controlled_node_enrollments_v2
           (owner_user_id, os, arch, (COALESCE(host_server_id, '')), stable_remote_binding_team_key)
         WHERE delivery = 'remote_link'
           AND revoked_at IS NULL
           AND encrypted_group_ticket IS NOT NULL`,
    )).rejects.toThrow();
    await db.execute('DELETE FROM controlled_node_enrollments_v2 WHERE id = ANY($1::uuid[])', [dupIds]);

    const invalidBeforeRetry = await db.queryOne<{ indisvalid: boolean }>(
      `SELECT i.indisvalid
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname = 'idx_enrollments_v2_stable_remote_group_binding'`,
    );
    expect(invalidBeforeRetry).toEqual({ indisvalid: false });

    // Counterexample: plain `IF NOT EXISTS` without invalid-index cleanup leaves ON CONFLICT broken!
    await expect(db.exec(
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_enrollments_v2_stable_remote_group_binding
         ON controlled_node_enrollments_v2
           (owner_user_id, os, arch, (COALESCE(host_server_id, '')), stable_remote_binding_team_key)
         WHERE delivery = 'remote_link'
           AND revoked_at IS NULL
           AND encrypted_group_ticket IS NOT NULL`,
    )).resolves.toBeUndefined();
    const brokenMint = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2,
        teamId,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(brokenMint.status).toBe(500);

    // Retry migration 135 cleanly outside an implicit TX: invalid index is replaced, healthy index keeps intact.
    const migration135 = await readFile(
      new URL('../src/db/migrations/135_controlled_node_unlimited_install_cmd_and_target_group.sql', import.meta.url),
      'utf8',
    );
    for (const stmt of splitSqlStatements(migration135)) {
      await db.exec(stmt.raw);
    }

    const recovered = await db.query<{ relname: string; indisvalid: boolean }>(
      `SELECT c.relname, i.indisvalid
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname IN ('idx_enrollments_v2_stable_remote_group_binding', 'idx_enrollments_v2_target_team_id')
        ORDER BY c.relname`,
    );
    expect(recovered).toEqual([
      { relname: 'idx_enrollments_v2_stable_remote_group_binding', indisvalid: true },
      { relname: 'idx_enrollments_v2_target_team_id', indisvalid: true },
    ]);

    const healthyOidBefore = await db.queryOne<{ oid: string }>(
      `SELECT c.oid::text AS oid
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname = 'idx_enrollments_v2_stable_remote_group_binding'`,
    );
    // Rerun a second time when healthy -> existing healthy index OID stays untouched!
    for (const stmt of splitSqlStatements(migration135)) {
      await db.exec(stmt.raw);
    }
    const healthyOidAfter = await db.queryOne<{ oid: string }>(
      `SELECT c.oid::text AS oid
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname = 'idx_enrollments_v2_stable_remote_group_binding'`,
    );
    expect(healthyOidAfter).toEqual(healthyOidBefore);

    // Real grouped remote_link ON CONFLICT now succeeds and conflict-reuses identically!
    const mint1 = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2,
        teamId,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(mint1.status).toBe(200);
    const body1 = await mint1.json() as { ticketId: string; ticket: string };

    const mint2 = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN,
        version: 2,
        teamId,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(mint2.status).toBe(200);
    const body2 = await mint2.json() as { ticketId: string; ticket: string };
    expect(body2).toEqual(body1);
  });

  it('serializes concurrent grouped mints with rollback disable+revoke across two PG connections without touching ungrouped tickets', async () => {
    const ownerUser = `u_${hex(4)}`;
    const adminUser = `adm_${hex(4)}`;
    await createUser(db, ownerUser);
    await createUser(db, adminUser);
    await db.execute('UPDATE users SET is_admin = TRUE WHERE id = $1', [adminUser]);
    const ownerAuth = await owner(ownerUser);
    const adminAuth = await owner(adminUser);

    const teamId = `grp_rollback_race_${hex(4)}`;
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'free', $4)`,
      [teamId, 'Rollback Race Team', ownerUser, Date.now()],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)`,
      [teamId, ownerUser, Date.now()],
    );

    const wrapBarrier = (inner: Database, predicate: (sql: string) => boolean) => {
      let markReached!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((r) => { markReached = r; });
      const gate = new Promise<void>((r) => { release = r; });
      let fired = false;
      const wrapTx = (tx: Database): Database => {
        const wrapped = Object.create(Object.getPrototypeOf(tx)) as Database;
        Object.assign(wrapped, tx, {
          query: async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
            if (!fired && predicate(sql)) {
              fired = true;
              markReached();
              await gate;
            }
            return tx.query<T>(sql, params);
          },
          exec: tx.exec.bind(tx),
          close: tx.close.bind(tx),
          hasPool: tx.hasPool.bind(tx),
          isDedicatedConnection: tx.isDedicatedConnection.bind(tx),
          withConnection: tx.withConnection.bind(tx),
          transaction: async <T>(fn: (nested: Database) => Promise<T>) => fn(wrapTx(tx)),
          queryOne: async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
            if (!fired && predicate(sql)) {
              fired = true;
              markReached();
              await gate;
            }
            return tx.queryOne<T>(sql, params);
          },
          execute: async (sql: string, params?: unknown[]) => {
            if (!fired && predicate(sql)) {
              fired = true;
              markReached();
              await gate;
            }
            return tx.execute(sql, params);
          },
        });
        return wrapped;
      };
      const wrappedDb = Object.create(Object.getPrototypeOf(inner)) as Database;
      Object.assign(wrappedDb, inner, {
        query: inner.query.bind(inner),
        queryOne: inner.queryOne.bind(inner),
        execute: inner.execute.bind(inner),
        exec: inner.exec.bind(inner),
        close: inner.close.bind(inner),
        hasPool: inner.hasPool.bind(inner),
        isDedicatedConnection: inner.isDedicatedConnection.bind(inner),
        withConnection: inner.withConnection.bind(inner),
        transaction: async <T>(fn: (tx: Database) => Promise<T>) => inner.transaction((tx) => fn(wrapTx(tx))),
      });
      return { db: wrappedDb, reached, release };
    };
    const appWithDb = (dbOverride: Database) => {
      const app = new Hono();
      app.use('*', async (c, next) => {
        (c as unknown as { env: Record<string, unknown> }).env = {
          DB: dbOverride,
          BOT_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
          JWT_SIGNING_KEY: 'unused',
          SERVER_URL: 'http://localhost',
          DATABASE_URL: 'unused',
          NODE_ENV: process.env.NODE_ENV,
        };
        await next();
      });
      app.route('/api/enroll', createEnrollRoutes(artifactCatalog));
      app.route('/api/admin', adminRoutes);
      return app;
    };

    const conn1 = createDatabase(process.env.TEST_DATABASE_URL!);
    const conn2 = createDatabase(process.env.TEST_DATABASE_URL!);
    try {
      // Enable Stage B via real admin HTTP endpoint + keep one active ungrouped ticket on record.
      expect((await appWithDb(conn1).request('/api/admin/rollout/controlled-node-target-group', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminAuth.accountToken}` },
        body: JSON.stringify({ ready: true }),
      })).status).toBe(200);

      const ungroupedMint = await appWithDb(conn1).request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(ownerUser, ownerAuth),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, os: 'linux', arch: 'x64', delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK }),
      });
      expect(ungroupedMint.status).toBe(200);
      const { ticketId: ungroupedId, ticket: ungroupedTicket } = await ungroupedMint.json() as { ticketId: string; ticket: string };

      // Interleaving 1: Mint reads rollout state (acquiring FOR SHARE) and pauses right BEFORE INSERT INTO controlled_node_enrollments_v2.
      // Concurrent rollback on conn2 must block on FOR SHARE until mint finishes INSERT + commits, then revoke that newly minted ticket!
      const mintBarrier = wrapBarrier(conn1, (sql) => sql.includes('INSERT INTO controlled_node_enrollments_v2'));
      const inflightMintPromise = appWithDb(mintBarrier.db).request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(ownerUser, ownerAuth),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId, os: 'linux', arch: 'x64', delivery: CONTROLLED_NODE_TICKET_DELIVERY.INSTALL_COMMAND }),
      });
      await mintBarrier.reached;

      const rollbackPromise = appWithDb(conn2).request('/api/admin/rollout/controlled-node-target-group', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminAuth.accountToken}` },
        body: JSON.stringify({ ready: false, revokeGroupedTickets: true }),
      });
      // Confirm rollback does NOT overtake the in-flight mint lock before mint commits.
      await new Promise((r) => setTimeout(r, 80));
      mintBarrier.release();

      const [mintRes, rollbackRes] = await Promise.all([inflightMintPromise, rollbackPromise]);
      expect(mintRes.status).toBe(200);
      const { ticketId: racingGroupedId } = await mintRes.json() as { ticketId: string };
      expect(rollbackRes.status).toBe(200);
      expect(await rollbackRes.json()).toMatchObject({
        ok: true,
        targetGroupRedeemReady: false,
        effectiveReady: false,
        revokedGroupedTickets: 1,
        activeGroupedTickets: 0,
      });

      // After rollback returns, NO active unrevoked grouped ticket exists (including the racing in-flight one).
      expect(await db.queryOne(
        'SELECT revoked_at IS NOT NULL AS is_revoked FROM controlled_node_enrollments_v2 WHERE id = $1',
        [racingGroupedId],
      )).toEqual({ is_revoked: true });
      expect(await db.queryOne(
        'SELECT COUNT(*)::int AS count FROM controlled_node_enrollments_v2 WHERE target_team_id IS NOT NULL AND revoked_at IS NULL',
      )).toEqual({ count: 0 });

      // Interleaving 2: Rollback acquires exclusive lock on controlled_node_rollout_state first; concurrent grouped mint waits on FOR SHARE -> 503.
      expect((await appWithDb(conn1).request('/api/admin/rollout/controlled-node-target-group', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminAuth.accountToken}` },
        body: JSON.stringify({ ready: true }),
      })).status).toBe(200);

      const rollbackBarrier = wrapBarrier(conn1, (sql) => sql.includes('UPDATE controlled_node_enrollments_v2'));
      const rollbackFirstPromise = appWithDb(rollbackBarrier.db).request('/api/admin/rollout/controlled-node-target-group', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminAuth.accountToken}` },
        body: JSON.stringify({ ready: false, revokeGroupedTickets: true }),
      });
      await rollbackBarrier.reached;

      const blockedMintPromise = appWithDb(conn2).request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(ownerUser, ownerAuth),
        body: JSON.stringify({ abiProfile: CONTROLLED_NODE_ABI_MODERN, version: 2, teamId, os: 'linux', arch: 'x64' }),
      });
      await new Promise((r) => setTimeout(r, 80));
      rollbackBarrier.release();

      const [rbFirstRes, blockedMintRes] = await Promise.all([rollbackFirstPromise, blockedMintPromise]);
      expect(rbFirstRes.status).toBe(200);
      expect(blockedMintRes.status).toBe(503);
      expect(await db.queryOne(
        'SELECT COUNT(*)::int AS count FROM controlled_node_enrollments_v2 WHERE target_team_id IS NOT NULL AND revoked_at IS NULL',
      )).toEqual({ count: 0 });

      // Existing ungrouped tickets remain completely untouched and downloadable.
      expect(await db.queryOne('SELECT revoked_at FROM controlled_node_enrollments_v2 WHERE id = $1', [ungroupedId]))
        .toEqual({ revoked_at: null });
      expect((await appWithDb(conn1).request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${ungroupedTicket}` },
      })).status).toBe(200);
    } finally {
      await conn1.close();
      await conn2.close();
    }
  });

  it('upgrades pre-142 PG18 schema with active/revoked rows cleanly, recovers invalid concurrent desktop index on retry, preserves pre-142 rolling SQL, and serializes concurrent mints of both editions', async () => {
    const isoDbName = `enroll_mig142_${hex(4)}`;
    const migrationsDir = join(process.cwd(), 'src/db/migrations');
    const resolvedMigrationsDir = (await readdir(migrationsDir).catch(() => null))
      ? migrationsDir
      : join(process.cwd(), 'server/src/db/migrations');
    const pre142Dir = await mkdtemp(join(tmpdir(), 'imcodes-pre142-'));
    const migrationFiles = (await readdir(resolvedMigrationsDir))
      .filter((f) => f.endsWith('.sql'))
      .sort((a, b) => a.localeCompare(b));
    for (const file of migrationFiles.filter((name) => !name.startsWith('142_'))) {
      await symlink(join(resolvedMigrationsDir, file), join(pre142Dir, file));
    }

    await db.exec(`CREATE DATABASE "${isoDbName}"`);
    const baseUrl = new URL(process.env.TEST_DATABASE_URL!);
    baseUrl.pathname = `/${isoDbName}`;
    const isoDb = createDatabase(baseUrl.toString());

    const dropIsoDb = async () => {
      await isoDb.close().catch(() => {});
      await rm(pre142Dir, { recursive: true, force: true }).catch(() => {});
      await db.execute(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [isoDbName],
      ).catch(() => {});
      await db.exec(`DROP DATABASE IF EXISTS "${isoDbName}"`).catch(() => {});
    };

    try {
      await runMigrations(isoDb, { publicDir: pre142Dir, quiet: true });
      await setControlledNodeTargetGroupRedeemReady(isoDb, true);

      const userId = `u_mig142_${hex(4)}`;
      await isoDb.execute(
        'INSERT INTO users (id, username, status, created_at) VALUES ($1, $2, $3, $4)',
        [userId, userId, 'active', Date.now()],
      );
      const o = { accountToken: signJwt({ sub: userId, role: 'owner' }, 'unused', 3600) };
      const teamId = `grp_mig142_${hex(4)}`;
      await isoDb.execute(
        `INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'free', $4)`,
        [teamId, 'Mig142 Team', userId, Date.now()],
      );
      await isoDb.execute(
        `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)`,
        [teamId, userId, Date.now()],
      );

      // Seed pre-142 rows (NO with_remote_desktop or encrypted_desktop_ticket columns exist yet):
      // active ungrouped remote_link, revoked ungrouped remote_link, active grouped remote_link, and active install_command.
      const preUngroupedTicket = hex(32);
      const preGroupedTicket = hex(32);
      const preRevokedTicket = hex(32);
      const preInstallCode = 'PRE246HKMNPQ';
      const now = Date.now();
      const mkCode = () => encryptBotConfig({
        enrollCode: hex(32), codeHash: sha256(hex(32)), os: 'linux', arch: 'x64', serverUrl: 'http://localhost',
      }, TEST_ENCRYPTION_KEY);

      const preUngrouped = await isoDb.queryOne<{ id: string }>(
        `INSERT INTO controlled_node_enrollments_v2
           (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256, encrypted_code, encrypted_ticket,
            delivery, consumed_count, max_consumes, ticket_expires_at, expires_at, reusable, created_at, abi_profile, abi_variants)
         VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, $6, 'remote_link', 0, NULL, NULL, NULL, TRUE, $7, 'modern', '{}'::jsonb)
         RETURNING id`,
        [sha256(preUngroupedTicket), sha256(hex(32)), userId, sha256(FAKE_BINARY), mkCode(), encryptBotConfig({ ticket: preUngroupedTicket }, TEST_ENCRYPTION_KEY), now],
      );
      const preRevoked = await isoDb.queryOne<{ id: string }>(
        `INSERT INTO controlled_node_enrollments_v2
           (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256, encrypted_code, encrypted_ticket,
            delivery, consumed_count, max_consumes, ticket_expires_at, expires_at, reusable, created_at, revoked_at, abi_profile, abi_variants)
         VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, $6, 'remote_link', 0, NULL, NULL, NULL, TRUE, $7, $8, 'modern', '{}'::jsonb)
         RETURNING id`,
        [sha256(preRevokedTicket), sha256(hex(32)), userId, sha256(FAKE_BINARY), mkCode(), encryptBotConfig({ ticket: preRevokedTicket }, TEST_ENCRYPTION_KEY), now, now - 1000],
      );
      const preGrouped = await isoDb.queryOne<{ id: string }>(
        `INSERT INTO controlled_node_enrollments_v2
           (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256, encrypted_code, encrypted_ticket, encrypted_group_ticket,
            delivery, consumed_count, max_consumes, ticket_expires_at, expires_at, reusable, created_at, abi_profile, abi_variants,
            target_team_id, stable_remote_binding_team_key)
         VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, NULL, $6, 'remote_link', 0, NULL, NULL, NULL, TRUE, $7, 'modern', '{}'::jsonb, $8, $9)
         RETURNING id`,
        [sha256(preGroupedTicket), sha256(hex(32)), userId, sha256(FAKE_BINARY), mkCode(), encryptBotConfig({ ticket: preGroupedTicket }, TEST_ENCRYPTION_KEY), now, teamId, teamId],
      );
      const preCmd = await isoDb.queryOne<{ id: string }>(
        `INSERT INTO controlled_node_enrollments_v2
           (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256, encrypted_code,
            delivery, consumed_count, max_consumes, ticket_expires_at, expires_at, reusable, created_at, install_code_hash, abi_profile, abi_variants)
         VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, 'install_command', 0, NULL, $6, NULL, TRUE, $7, $8, 'modern', '{}'::jsonb)
         RETURNING id`,
        [sha256(hex(32)), sha256(hex(32)), userId, sha256(FAKE_BINARY), mkCode(), now + 60_000, now, sha256(preInstallCode)],
      );

      // Apply migration 142 via the real runner
      await runMigrations(isoDb, { publicDir: resolvedMigrationsDir, quiet: true });

      const preRows = await isoDb.query<{ id: string; with_remote_desktop: boolean; revoked_at: string | null; encrypted_desktop_ticket: string | null }>(
        'SELECT id, with_remote_desktop, revoked_at, encrypted_desktop_ticket FROM controlled_node_enrollments_v2 WHERE id = ANY($1::uuid[])',
        [[preUngrouped!.id, preRevoked!.id, preGrouped!.id, preCmd!.id]],
      );
      const byPreId = new Map(preRows.map((r) => [r.id, r]));
      expect(byPreId.get(preUngrouped!.id)).toMatchObject({ with_remote_desktop: false, revoked_at: null, encrypted_desktop_ticket: null });
      expect(byPreId.get(preRevoked!.id)?.with_remote_desktop).toBe(false);
      expect(byPreId.get(preRevoked!.id)?.revoked_at).not.toBeNull();
      expect(byPreId.get(preGrouped!.id)).toMatchObject({ with_remote_desktop: false, revoked_at: null, encrypted_desktop_ticket: null });
      expect(byPreId.get(preCmd!.id)).toMatchObject({ with_remote_desktop: false, revoked_at: null, encrypted_desktop_ticket: null });

      // Simulate an interrupted 142 CREATE UNIQUE INDEX CONCURRENTLY leaving idx_enrollments_v2_stable_remote_desktop_binding INVALID, then retry runMigrations!
      await isoDb.exec('DROP INDEX IF EXISTS idx_enrollments_v2_stable_remote_desktop_binding');
      const dupDesktopIds: string[] = [];
      for (let i = 0; i < 2; i++) {
        const dup = await isoDb.queryOne<{ id: string }>(
          `INSERT INTO controlled_node_enrollments_v2
             (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
              encrypted_code, encrypted_ticket, encrypted_group_ticket, encrypted_desktop_ticket,
              delivery, consumed_count, max_consumes, ticket_expires_at, expires_at, reusable,
              created_at, abi_profile, abi_variants, with_remote_desktop)
           VALUES ($1, $2, $3, 'linux', 'x64', $4, 'enc', NULL, NULL, 'desk-enc', 'remote_link',
                   0, NULL, NULL, NULL, TRUE, $5, 'modern', '{}'::jsonb, TRUE)
           RETURNING id`,
          [sha256(hex(16)), sha256(hex(16)), userId, sha256(FAKE_BINARY), now],
        );
        dupDesktopIds.push(dup!.id);
      }
      await expect(isoDb.exec(
        `CREATE UNIQUE INDEX CONCURRENTLY idx_enrollments_v2_stable_remote_desktop_binding
           ON controlled_node_enrollments_v2
             (owner_user_id, os, arch, (COALESCE(host_server_id, '')), (COALESCE(stable_remote_binding_team_key, '')))
           WHERE delivery = 'remote_link' AND revoked_at IS NULL AND encrypted_desktop_ticket IS NOT NULL`,
      )).rejects.toThrow();
      await isoDb.execute('DELETE FROM controlled_node_enrollments_v2 WHERE id = ANY($1::uuid[])', [dupDesktopIds]);
      await isoDb.execute('DELETE FROM _migrations WHERE name = $1', ['142_controlled_node_linux_desktop_links.sql']);

      await runMigrations(isoDb, { publicDir: resolvedMigrationsDir, quiet: true });
      const desktopIdx = await isoDb.queryOne<{ indisvalid: boolean; oid: string }>(
        `SELECT i.indisvalid, c.oid::text AS oid
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema()
            AND c.relname = 'idx_enrollments_v2_stable_remote_desktop_binding'`,
      );
      expect(desktopIdx?.indisvalid).toBe(true);

      // Rolling pre-142 replica SQL still hits pre-142 ungrouped index and reuses the pre-142 ungrouped row!
      const legacyInsert = await isoDb.queryOne<{ id: string; encrypted_ticket: string }>(
        `INSERT INTO controlled_node_enrollments_v2
           (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
            encrypted_code, encrypted_ticket, delivery, consumed_count,
            max_consumes, ticket_expires_at, expires_at, reusable, created_at,
            host_server_id, install_code_hash, abi_profile, abi_variants)
         VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, $6, 'remote_link', 0, NULL, NULL, NULL, TRUE, $7, NULL, NULL, 'modern', '{}'::jsonb)
         ON CONFLICT (owner_user_id, os, arch, (COALESCE(host_server_id, '')))
           WHERE delivery = 'remote_link' AND revoked_at IS NULL AND encrypted_ticket IS NOT NULL
         DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id
         RETURNING id, encrypted_ticket`,
        [sha256(hex(32)), sha256(hex(32)), userId, sha256(FAKE_BINARY), mkCode(), encryptBotConfig({ ticket: hex(32) }, TEST_ENCRYPTION_KEY), now],
      );
      expect(legacyInsert?.id).toBe(preUngrouped!.id);

      // App mounted on isoDb: pre-142 install command renders headless; concurrent interleaved mints converge cleanly!
      const isoApp = buildApp({ dbOverride: isoDb, controlledNodeTargetGroupEnabled: 'true' });
      isoApp.route('/i', controlledNodeInstallCommandRoutes);
      const preScriptRes = await isoApp.request(`/i/${preInstallCode}`);
      expect(preScriptRes.status).toBe(200);
      expect(await preScriptRes.text()).not.toContain('--with-remote-desktop');

      const mintParallel = (withRd: boolean, withTeam?: string) => isoApp.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({
          version: 2,
          abiProfile: CONTROLLED_NODE_ABI_MODERN,
          os: 'linux',
          arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
          ...(withTeam ? { teamId: withTeam } : {}),
          ...(withRd ? { withRemoteDesktop: true } : {}),
        }),
      });

      const ungroupedResults = await Promise.all([
        mintParallel(false),
        mintParallel(true),
        mintParallel(false),
        mintParallel(true),
      ]);
      for (const r of ungroupedResults) expect(r.status).toBe(200);
      const ungroupedBodies = await Promise.all(ungroupedResults.map((r) => r.json() as Promise<{ ticketId: string; ticket: string }>));
      expect(ungroupedBodies[0]!.ticketId).toBe(preUngrouped!.id);
      expect(ungroupedBodies[2]!.ticketId).toBe(preUngrouped!.id);
      expect(ungroupedBodies[0]!.ticket).toBe(preUngroupedTicket);
      expect(ungroupedBodies[1]!.ticketId).toBe(ungroupedBodies[3]!.ticketId);
      expect(ungroupedBodies[1]!.ticketId).not.toBe(preUngrouped!.id);

      const groupedResults = await Promise.all([
        mintParallel(false, teamId),
        mintParallel(true, teamId),
        mintParallel(false, teamId),
        mintParallel(true, teamId),
      ]);
      for (const r of groupedResults) expect(r.status).toBe(200);
      const groupedBodies = await Promise.all(groupedResults.map((r) => r.json() as Promise<{ ticketId: string; ticket: string }>));
      expect(groupedBodies[0]!.ticketId).toBe(preGrouped!.id);
      expect(groupedBodies[2]!.ticketId).toBe(preGrouped!.id);
      expect(groupedBodies[0]!.ticket).toBe(preGroupedTicket);
      expect(groupedBodies[1]!.ticketId).toBe(groupedBodies[3]!.ticketId);
      expect(groupedBodies[1]!.ticketId).not.toBe(preGrouped!.id);

      // Listing excludes pre-142 revoked row and reports all 4 active independent links cleanly.
      const listedRes = await isoApp.request('/api/enroll/v2/tickets/remote-links', {
        headers: { authorization: `Bearer ${o.accountToken}` },
      });
      expect(listedRes.status).toBe(200);
      const { links: isoLinks } = await listedRes.json() as {
        links: Array<{ ticketId: string; withRemoteDesktop?: boolean }>;
      };
      expect(isoLinks.some((l) => l.ticketId === preRevoked!.id)).toBe(false);
      expect(isoLinks.map((l) => [l.ticketId, l.withRemoteDesktop])).toEqual(expect.arrayContaining([
        [preUngrouped!.id, false],
        [ungroupedBodies[1]!.ticketId, true],
        [preGrouped!.id, false],
        [groupedBodies[1]!.ticketId, true],
      ]));

      // Revoking ungrouped RD leaves pre-142 ungrouped headless active; revoking grouped headless leaves grouped RD active.
      expect(await (await isoApp.request('/api/enroll/v2/ticket', {
        method: 'DELETE',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({
          version: 2, abiProfile: CONTROLLED_NODE_ABI_MODERN, os: 'linux', arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK, withRemoteDesktop: true,
        }),
      })).json()).toEqual({ revoked: true });
      expect((await isoApp.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${preUngroupedTicket}` },
      })).status).toBe(200);

      expect(await (await isoApp.request('/api/enroll/v2/ticket', {
        method: 'DELETE',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({
          version: 2, abiProfile: CONTROLLED_NODE_ABI_MODERN, os: 'linux', arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK, teamId,
        }),
      })).json()).toEqual({ revoked: true });
      expect((await isoApp.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${groupedBodies[1]!.ticket}` },
      })).status).toBe(200);
    } finally {
      await dropIsoDb();
    }
  });
});

describe('remote_link stale/undecryptable key recovery (real PostgreSQL)', () => {
  const OLD_ROTATED_KEY = 'old-rotated-bot-encryption-key-do-not-use';

  beforeAll(async () => {
    // Earlier migration-135 replay tests overwrite controlled_node_enrollments_v2_stable_ticket_shape on shared db;
    // ensure migration 142's constraint is active for with_remote_desktop tests.
    const migration142 = await readFile(
      new URL('../src/db/migrations/142_controlled_node_linux_desktop_links.sql', import.meta.url),
      'utf8',
    );
    for (const stmt of splitSqlStatements(migration142)) {
      await db.exec(stmt.raw);
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await setControlledNodeTargetGroupRedeemReady(db, false);
  });

  async function seedTeam(teamId: string, ownerId: string) {
    const now = Date.now();
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, plan, created_at)
       VALUES ($1, $2, $3, 'free', $4) ON CONFLICT DO NOTHING`,
      [teamId, `Team ${teamId}`, ownerId, now],
    );
    await db.execute(
      `INSERT INTO team_members (team_id, user_id, role, joined_at)
       VALUES ($1, $2, 'owner', $3) ON CONFLICT DO NOTHING`,
      [teamId, ownerId, now],
    );
  }

  it('revokes rotated-key ungrouped win/x64 remote_link concurrently, re-mints cleanly, and stays idempotent without logging secrets', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const { default: logger } = await import('../src/util/logger.js');
    const warnSpy = vi.spyOn(logger, 'warn');

    const oldTicket = hex(32);
    const oldEnrollCode = hex(32);
    const oldEncCode = encryptBotConfig({
      enrollCode: oldEnrollCode,
      codeHash: sha256(oldEnrollCode),
      os: 'win',
      arch: 'x64',
      serverUrl: 'http://localhost',
    }, OLD_ROTATED_KEY);
    const oldEncTicket = encryptBotConfig({ ticket: oldTicket }, OLD_ROTATED_KEY);

    const poisoned = await db.queryOne<{ id: string }>(
      `INSERT INTO controlled_node_enrollments_v2
         (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
          encrypted_code, encrypted_ticket, delivery, consumed_count, max_consumes,
          ticket_expires_at, expires_at, reusable, created_at, abi_profile, abi_variants, with_remote_desktop)
       VALUES ($1, $2, $3, 'win', 'x64', $4, $5, $6, 'remote_link', 0, NULL,
               NULL, NULL, TRUE, $7, 'modern', '{}'::jsonb, FALSE)
       RETURNING id`,
      [sha256(oldTicket), sha256(oldEnrollCode), userId, sha256(FAKE_WINDOWS_SIGNED_PE), oldEncCode, oldEncTicket, Date.now()],
    );
    expect(poisoned?.id).toBeTruthy();

    const mintWin = () => app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'win',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });

    const [resA, resB] = await Promise.all([mintWin(), mintWin()]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = await resA.json() as { ticketId: string; ticket: string };
    const bodyB = await resB.json() as { ticketId: string; ticket: string };
    expect(bodyA.ticketId).not.toBe(poisoned!.id);
    expect(bodyB.ticketId).toBe(bodyA.ticketId);
    expect(bodyB.ticket).toBe(bodyA.ticket);
    expect(bodyA.ticket).not.toBe(oldTicket);

    const oldRow = await db.queryOne<{ revoked_at: number | null }>(
      'SELECT revoked_at FROM controlled_node_enrollments_v2 WHERE id = $1',
      [poisoned!.id],
    );
    expect(oldRow?.revoked_at).toEqual(expect.any(Number));

    const activeRows = await db.query<{ id: string }>(
      `SELECT id FROM controlled_node_enrollments_v2
        WHERE owner_user_id = $1 AND os = 'win' AND arch = 'x64'
          AND delivery = 'remote_link' AND revoked_at IS NULL`,
      [userId],
    );
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0]!.id).toBe(bodyA.ticketId);

    const repeatRes = await mintWin();
    expect(repeatRes.status).toBe(200);
    const repeatBody = await repeatRes.json() as { ticketId: string; ticket: string };
    expect(repeatBody).toMatchObject({ ticketId: bodyA.ticketId, ticket: bodyA.ticket });

    const dlRes = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${bodyA.ticket}` },
    });
    expect(dlRes.status).toBe(200);

    expect(warnSpy).toHaveBeenCalled();
    const serializedWarns = JSON.stringify(warnSpy.mock.calls);
    expect(serializedWarns).not.toContain(TEST_ENCRYPTION_KEY);
    expect(serializedWarns).not.toContain(OLD_ROTATED_KEY);
    expect(serializedWarns).not.toContain(oldTicket);
    expect(serializedWarns).not.toContain(oldEnrollCode);
    expect(serializedWarns).not.toContain(oldEncTicket);
    expect(serializedWarns).not.toContain(oldEncCode);
    expect(serializedWarns).not.toContain(bodyA.ticket);
  });

  it('revokes rotated-key grouped (targetTeamId) remote_link atomically inside the transaction and preserves idempotency', async () => {
    await setControlledNodeTargetGroupRedeemReady(db, true);
    const app = buildApp({ controlledNodeTargetGroupEnabled: 'true' });
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const teamId = `grp_recover_${hex(4)}`;
    await seedTeam(teamId, userId);

    const oldTicket = hex(32);
    const oldEnrollCode = hex(32);
    const oldEncCode = encryptBotConfig({
      enrollCode: oldEnrollCode,
      codeHash: sha256(oldEnrollCode),
      os: 'linux',
      arch: 'x64',
      serverUrl: 'http://localhost',
    }, OLD_ROTATED_KEY);
    const oldEncGroupTicket = encryptBotConfig({ ticket: oldTicket }, OLD_ROTATED_KEY);

    const poisoned = await db.queryOne<{ id: string }>(
      `INSERT INTO controlled_node_enrollments_v2
         (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
          encrypted_code, encrypted_ticket, encrypted_group_ticket, encrypted_desktop_ticket,
          delivery, consumed_count, max_consumes, ticket_expires_at, expires_at, reusable,
          created_at, abi_profile, abi_variants, target_team_id, stable_remote_binding_team_key, with_remote_desktop)
       VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, NULL, $6, NULL, 'remote_link', 0, NULL,
               NULL, NULL, TRUE, $7, 'modern', '{}'::jsonb, $8, $9, FALSE)
       RETURNING id`,
      [sha256(oldTicket), sha256(oldEnrollCode), userId, sha256(FAKE_BINARY), oldEncCode, oldEncGroupTicket, Date.now(), teamId, teamId],
    );
    expect(poisoned?.id).toBeTruthy();

    const mintGrouped = () => app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'linux',
        arch: 'x64',
        teamId,
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });

    const res = await mintGrouped();
    expect(res.status).toBe(200);
    const body = await res.json() as { ticketId: string; ticket: string; targetTeamId: string | null };
    expect(body.ticketId).not.toBe(poisoned!.id);
    expect(body.ticket).not.toBe(oldTicket);
    expect(body.targetTeamId).toBe(teamId);

    const oldRow = await db.queryOne<{ revoked_at: number | null }>(
      'SELECT revoked_at FROM controlled_node_enrollments_v2 WHERE id = $1',
      [poisoned!.id],
    );
    expect(oldRow?.revoked_at).toEqual(expect.any(Number));

    const repeat = await mintGrouped();
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toMatchObject({ ticketId: body.ticketId, ticket: body.ticket, targetTeamId: teamId });

    const dlRes = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${body.ticket}` },
    });
    expect(dlRes.status).toBe(200);
  });

  it('revokes rotated-key linux/x64 withRemoteDesktop remote_link without disturbing sibling headless link', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    // Healthy headless linux/x64 link under the current key must remain untouched.
    const headlessRes = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(headlessRes.status).toBe(200);
    const headlessBody = await headlessRes.json() as { ticketId: string; ticket: string };

    const oldRdTicket = hex(32);
    const oldRdEnrollCode = hex(32);
    const oldRdEncCode = encryptBotConfig({
      enrollCode: oldRdEnrollCode,
      codeHash: sha256(oldRdEnrollCode),
      os: 'linux',
      arch: 'x64',
      serverUrl: 'http://localhost',
      withRemoteDesktop: 'true',
    }, OLD_ROTATED_KEY);
    const oldRdEncDesktopTicket = encryptBotConfig({ ticket: oldRdTicket }, OLD_ROTATED_KEY);

    const poisonedRd = await db.queryOne<{ id: string }>(
      `INSERT INTO controlled_node_enrollments_v2
         (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
          encrypted_code, encrypted_ticket, encrypted_group_ticket, encrypted_desktop_ticket,
          delivery, consumed_count, max_consumes, ticket_expires_at, expires_at, reusable,
          created_at, abi_profile, abi_variants, with_remote_desktop)
       VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, NULL, NULL, $6, 'remote_link', 0, NULL,
               NULL, NULL, TRUE, $7, 'modern', '{}'::jsonb, TRUE)
       RETURNING id`,
      [sha256(oldRdTicket), sha256(oldRdEnrollCode), userId, sha256(FAKE_BINARY), oldRdEncCode, oldRdEncDesktopTicket, Date.now()],
    );
    expect(poisonedRd?.id).toBeTruthy();

    const mintRd = () => app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'linux',
        arch: 'x64',
        withRemoteDesktop: true,
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });

    const rdRes = await mintRd();
    expect(rdRes.status).toBe(200);
    const rdBody = await rdRes.json() as { ticketId: string; ticket: string; withRemoteDesktop?: boolean };
    expect(rdBody.ticketId).not.toBe(poisonedRd!.id);
    expect(rdBody.ticketId).not.toBe(headlessBody.ticketId);
    expect(rdBody.withRemoteDesktop).toBe(true);

    const oldRdRow = await db.queryOne<{ revoked_at: number | null }>(
      'SELECT revoked_at FROM controlled_node_enrollments_v2 WHERE id = $1',
      [poisonedRd!.id],
    );
    expect(oldRdRow?.revoked_at).toEqual(expect.any(Number));

    const headlessRow = await db.queryOne<{ revoked_at: number | null }>(
      'SELECT revoked_at FROM controlled_node_enrollments_v2 WHERE id = $1',
      [headlessBody.ticketId],
    );
    expect(headlessRow?.revoked_at).toBeNull();

    const repeatRd = await mintRd();
    expect(repeatRd.status).toBe(200);
    expect(await repeatRd.json()).toMatchObject({ ticketId: rdBody.ticketId, ticket: rdBody.ticket });

    const dlRes = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${rdBody.ticket}` },
    });
    expect(dlRes.status).toBe(200);
  });

  it('revokes remote_link when encrypted_code is corrupt/unreadable even if encrypted_ticket decrypts', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    const validTicket = hex(32);
    const validEncTicket = encryptBotConfig({ ticket: validTicket }, TEST_ENCRYPTION_KEY);
    const poisonedEncCode = encryptBotConfig({
      enrollCode: hex(32),
      codeHash: sha256(hex(32)),
      os: 'linux',
      arch: 'x64',
      serverUrl: 'http://localhost',
    }, OLD_ROTATED_KEY);

    const poisoned = await db.queryOne<{ id: string }>(
      `INSERT INTO controlled_node_enrollments_v2
         (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
          encrypted_code, encrypted_ticket, delivery, consumed_count, max_consumes,
          ticket_expires_at, expires_at, reusable, created_at, abi_profile, abi_variants, with_remote_desktop)
       VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, $6, 'remote_link', 0, NULL,
               NULL, NULL, TRUE, $7, 'modern', '{}'::jsonb, FALSE)
       RETURNING id`,
      [sha256(validTicket), sha256(hex(32)), userId, sha256(FAKE_BINARY), poisonedEncCode, validEncTicket, Date.now()],
    );

    const res = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ticketId: string; ticket: string };
    expect(body.ticketId).not.toBe(poisoned!.id);
    expect(body.ticket).not.toBe(validTicket);

    // Recovered row's encrypted_code now downloads cleanly instead of failing 500 ticket_decrypt_failed.
    const dlRes = await app.request('/api/enroll/v2/download', {
      headers: { authorization: `Bearer ${body.ticket}` },
    });
    expect(dlRes.status).toBe(200);
  });

  it('fails closed (500 ticket_mint_failed) after a single bounded retry if the re-minted row still fails verification', async () => {
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);
    const { default: logger } = await import('../src/util/logger.js');
    const errorSpy = vi.spyOn(logger, 'error');

    const oldTicket = hex(32);
    const poisoned = await db.queryOne<{ id: string }>(
      `INSERT INTO controlled_node_enrollments_v2
         (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
          encrypted_code, encrypted_ticket, delivery, consumed_count, max_consumes,
          ticket_expires_at, expires_at, reusable, created_at, abi_profile, abi_variants, with_remote_desktop)
       VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, $6, 'remote_link', 0, NULL,
               NULL, NULL, TRUE, $7, 'modern', '{}'::jsonb, FALSE)
       RETURNING id`,
      [
        sha256(oldTicket),
        sha256(hex(32)),
        userId,
        sha256(FAKE_BINARY),
        encryptBotConfig({ enrollCode: hex(32), codeHash: sha256(hex(32)), os: 'linux', arch: 'x64', serverUrl: 'http://localhost' }, OLD_ROTATED_KEY),
        encryptBotConfig({ ticket: oldTicket }, OLD_ROTATED_KEY),
        Date.now(),
      ],
    );

    let insertAttempts = 0;
    const wrapConn = (conn: Database): Database => new Proxy(conn, {
      get(target, prop, receiver) {
        if (prop === 'queryOne') {
          return async <T>(sql: string, params?: unknown[]): Promise<T | null> => {
            const row = await target.queryOne<Record<string, unknown>>(sql, params);
            if (row && sql.includes('INSERT INTO controlled_node_enrollments_v2')) {
              insertAttempts += 1;
              return { ...row, issued_encrypted_ticket: 'corrupt-ciphertext-after-mint' } as T;
            }
            return row as T | null;
          };
        }
        if (prop === 'transaction') {
          return async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => (
            target.transaction((realTx) => fn(wrapConn(realTx)))
          );
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    const app = buildApp({ dbOverride: wrapConn(db) });
    const res = await app.request('/api/enroll/v2/ticket', {
      method: 'POST',
      headers: ticketHeaders(userId, o),
      body: JSON.stringify({
        version: 2,
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        os: 'linux',
        arch: 'x64',
        delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
      }),
    });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'ticket_mint_failed' });
    expect(insertAttempts).toBe(2);

    // Failed recovery transaction rolled back cleanly: original row was not left orphaned without a replacement.
    const activeRows = await db.query<{ id: string }>(
      `SELECT id FROM controlled_node_enrollments_v2
        WHERE owner_user_id = $1 AND os = 'linux' AND arch = 'x64'
          AND delivery = 'remote_link' AND revoked_at IS NULL`,
      [userId],
    );
    expect(activeRows.map((r) => r.id)).toEqual([poisoned!.id]);

    expect(errorSpy).toHaveBeenCalled();
    const serializedErrors = JSON.stringify(errorSpy.mock.calls);
    expect(serializedErrors).not.toContain(TEST_ENCRYPTION_KEY);
    expect(serializedErrors).not.toContain('corrupt-ciphertext-after-mint');
  });

  function encryptRawJsonForTest(value: unknown, encryptionKey: string): string {
    const key = createHash('sha256').update(encryptionKey, 'utf8').digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64');
  }

  it('recovers when issued_encrypted_ticket decrypts under current key to JSON null or non-object/non-string shape', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    for (const badTicketPayload of [null, [], 'raw-string', { ticket: 12345 }] as const) {
      await db.execute('DELETE FROM controlled_node_enrollments_v2 WHERE owner_user_id = $1', [userId]);
      const staleTicket = hex(32);
      const validEncCode = encryptBotConfig({
        enrollCode: hex(32),
        codeHash: sha256(hex(32)),
        os: 'linux',
        arch: 'x64',
        serverUrl: 'http://localhost',
      }, TEST_ENCRYPTION_KEY);
      const badEncTicket = encryptRawJsonForTest(badTicketPayload, TEST_ENCRYPTION_KEY);

      const poisoned = await db.queryOne<{ id: string }>(
        `INSERT INTO controlled_node_enrollments_v2
           (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
            encrypted_code, encrypted_ticket, delivery, consumed_count, max_consumes,
            ticket_expires_at, expires_at, reusable, created_at, abi_profile, abi_variants, with_remote_desktop)
         VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, $6, 'remote_link', 0, NULL,
                 NULL, NULL, TRUE, $7, 'modern', '{}'::jsonb, FALSE)
         RETURNING id`,
        [sha256(staleTicket), sha256(hex(32)), userId, sha256(FAKE_BINARY), validEncCode, badEncTicket, Date.now()],
      );

      const res = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({
          version: 2,
          abiProfile: CONTROLLED_NODE_ABI_MODERN,
          os: 'linux',
          arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { ticketId: string; ticket: string };
      expect(body.ticketId).not.toBe(poisoned!.id);

      const oldRow = await db.queryOne<{ revoked_at: number | null }>(
        'SELECT revoked_at FROM controlled_node_enrollments_v2 WHERE id = $1',
        [poisoned!.id],
      );
      expect(oldRow?.revoked_at).toEqual(expect.any(Number));
      expect((await app.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${body.ticket}` },
      })).status).toBe(200);
    }
  });

  it('recovers when encrypted_code decrypts under current key to JSON null or non-object/non-string shape without checking synthetic code_hash', async () => {
    const app = buildApp();
    const userId = `u_${hex(4)}`;
    await createUser(db, userId);
    const o = await owner(userId);

    for (const badCodePayload of [null, [], 42, { enrollCode: 12345 }, { enrollCode: '' }] as const) {
      await db.execute('DELETE FROM controlled_node_enrollments_v2 WHERE owner_user_id = $1', [userId]);
      const validTicket = hex(32);
      const validEncTicket = encryptBotConfig({ ticket: validTicket }, TEST_ENCRYPTION_KEY);
      const badEncCode = encryptRawJsonForTest(badCodePayload, TEST_ENCRYPTION_KEY);

      const poisoned = await db.queryOne<{ id: string }>(
        `INSERT INTO controlled_node_enrollments_v2
           (ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256,
            encrypted_code, encrypted_ticket, delivery, consumed_count, max_consumes,
            ticket_expires_at, expires_at, reusable, created_at, abi_profile, abi_variants, with_remote_desktop)
         VALUES ($1, $2, $3, 'linux', 'x64', $4, $5, $6, 'remote_link', 0, NULL,
                 NULL, NULL, TRUE, $7, 'modern', '{}'::jsonb, FALSE)
         RETURNING id`,
        [sha256(validTicket), sha256(hex(32)), userId, sha256(FAKE_BINARY), badEncCode, validEncTicket, Date.now()],
      );

      const res = await app.request('/api/enroll/v2/ticket', {
        method: 'POST',
        headers: ticketHeaders(userId, o),
        body: JSON.stringify({
          version: 2,
          abiProfile: CONTROLLED_NODE_ABI_MODERN,
          os: 'linux',
          arch: 'x64',
          delivery: CONTROLLED_NODE_TICKET_DELIVERY.REMOTE_LINK,
        }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { ticketId: string; ticket: string };
      expect(body.ticketId).not.toBe(poisoned!.id);

      const oldRow = await db.queryOne<{ revoked_at: number | null }>(
        'SELECT revoked_at FROM controlled_node_enrollments_v2 WHERE id = $1',
        [poisoned!.id],
      );
      expect(oldRow?.revoked_at).toEqual(expect.any(Number));
      expect((await app.request('/api/enroll/v2/download', {
        headers: { authorization: `Bearer ${body.ticket}` },
      })).status).toBe(200);
    }
  });
});
