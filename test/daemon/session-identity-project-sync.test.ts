import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getLocalSessionIdentityProfile,
  localSessionIdentityDbPath,
  putLocalSessionIdentityProfile,
  putLocalSessionIdentityProfileExact,
  removeLocalSessionIdentityProfile,
  resetIdentityStoreCacheForTests,
  setSessionIdentityReportSender,
} from '../../src/daemon/session-identity-local-store.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
import { getEffectiveSessionIdentityProfiles } from '../../src/daemon/session-identity-mcp-client.js';
import {
  handleSessionIdentityMigrateResponse,
  handleSessionIdentityPush,
  maybeSyncCanonicalProjectForSession,
  requestProjectIdentitySync,
  requestSessionIdentityMigration,
  resetSyncedCanonicalProjectCache,
  syncActiveProjectSubscriptions,
} from '../../src/daemon/session-identity-server-sync.js';
import {
  resetSessionIdentityResolverCacheForTests,
  resolveEffectiveIdentitiesWithSnapshot,
} from '../../src/daemon/session-identity-resolver.js';
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';
import {
  SESSION_IDENTITY_PROJECT_MAX_CHARS,
  SESSION_IDENTITY_SESSION_MAX_CHARS,
  SESSION_IDENTITY_SYNC_MAX_PROFILES,
  SESSION_IDENTITY_USER_MAX_CHARS,
  sessionIdentityContentLength,
  sessionIdentityLocalProjectOverrideKey,
} from '../../shared/session-identity.js';
import {
  listSessions,
  removeSession,
  upsertSession,
  type SessionRecord,
} from '../../src/store/session-store.js';

const CANONICAL_PROJECT = 'github.com/im4codes/imcodes';

function makeHome(): string {
  return mkdtempSync(join(tmpdir(), 'imcodes-project-sync-test-'));
}

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name: 'deck_imcodes_brain',
    projectName: 'imcodes',
    role: 'brain',
    agentType: 'codex-sdk',
    projectDir: '/tmp/imcodes',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: CANONICAL_PROJECT },
    ...overrides,
  };
}

describe('cross-device PROJECT identity daemon sync & local override isolation', () => {
  let home = makeHome();

  beforeEach(async () => {
    home = makeHome();
    vi.stubEnv('IMCODES_HOME', home);
    for (const s of listSessions()) removeSession(s.name);
    resetIdentityStoreCacheForTests();
    resetSessionIdentityResolverCacheForTests();
    resetSyncedCanonicalProjectCache();
    setSessionIdentityReportSender(null);
  });

  afterEach(async () => {
    for (const s of listSessions()) removeSession(s.name);
    setSessionIdentityReportSender(null);
    resetIdentityStoreCacheForTests();
    resetSessionIdentityResolverCacheForTests();
    resetSyncedCanonicalProjectCache();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it('emits PROJECT_REPORT for canonical projects, and ZERO reports for non-canonical tmp/local/* or local:* overrides', async () => {
    const reports: Array<Record<string, unknown>> = [];
    setSessionIdentityReportSender((report) => reports.push(report));

    const localOverrideKey = sessionIdentityLocalProjectOverrideKey('srv-1', CANONICAL_PROJECT);
    await putLocalSessionIdentityProfile({
      scope: 'project',
      scopeKey: localOverrideKey,
      content: 'local-only override',
      source: 'mcp',
    });
    await removeLocalSessionIdentityProfile('project', localOverrideKey);
    expect(reports).toHaveLength(0);

    await putLocalSessionIdentityProfile({
      scope: 'project',
      scopeKey: 'tmp',
      content: 'non-git tmp identity',
      source: 'mcp',
    });
    await removeLocalSessionIdentityProfile('project', 'tmp');
    expect(reports).toHaveLength(0);

    await putLocalSessionIdentityProfile({
      scope: 'project',
      scopeKey: 'local/deadbeef1234',
      content: 'local fallback identity',
      source: 'mcp',
    });
    await removeLocalSessionIdentityProfile('project', 'local/deadbeef1234');
    expect(reports).toHaveLength(0);

    await putLocalSessionIdentityProfile({
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      content: 'cloud shared canonical rule',
      source: 'mcp',
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      type: SESSION_IDENTITY_WS.PROJECT_REPORT,
      scopeKey: CANONICAL_PROJECT,
      content: 'cloud shared canonical rule',
      source: 'mcp',
    });

    await removeLocalSessionIdentityProfile('project', CANONICAL_PROJECT, { source: 'web' });
    expect(reports).toHaveLength(2);
    expect(reports[1]).toMatchObject({
      type: SESSION_IDENTITY_WS.PROJECT_REPORT,
      scopeKey: CANONICAL_PROJECT,
      deleted: true,
    });
  });

  it('local override shadows synced PROJECT on that daemon only, survives cloud PUSH updates, and clearing restores cloud rule', async () => {
    const reports: Array<Record<string, unknown>> = [];
    setSessionIdentityReportSender((report) => reports.push(report));

    await putLocalSessionIdentityProfileExact({
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      content: 'cloud-v1',
      contentHash: 'h-v1',
      revision: 1,
      updatedAt: 1000,
      source: 'web',
    });

    const overrideKey = sessionIdentityLocalProjectOverrideKey('srv-1', CANONICAL_PROJECT);
    await putLocalSessionIdentityProfile({
      scope: 'project',
      scopeKey: overrideKey,
      content: 'machine-a-local-override',
      source: 'mcp',
    });
    expect(reports).toHaveLength(0);

    // Effective resolution uses local override in place of synced cloud project identity
    const effective = await getEffectiveSessionIdentityProfiles(
      { projectKey: CANONICAL_PROJECT, sessionKey: 'srv-1:deck_imcodes_brain' },
      { endpoint: { serverId: 'srv-1', workerUrl: 'http://localhost', token: 'tok' } },
    );
    expect(effective.status).toBe('ok');
    if (effective.status === 'ok') {
      expect(effective.profiles.map((p) => [p.scope, p.content])).toEqual([
        ['project', 'machine-a-local-override'],
      ]);
    }

    const sessionResolved = await resolveEffectiveIdentitiesWithSnapshot(
      [makeSession()],
      { boundServerId: async () => 'srv-1' },
    );
    expect(sessionResolved.identities.get('deck_imcodes_brain')?.prompt).toContain('machine-a-local-override');
    expect(sessionResolved.identities.get('deck_imcodes_brain')?.prompt).not.toContain('cloud-v1');

    // Cloud PUSH updates the synced row while leaving the local override intact
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      content: 'cloud-v2',
      contentHash: 'h-v2',
      revision: 2,
      updatedAt: 2000,
    });
    expect(await getLocalSessionIdentityProfile('project', CANONICAL_PROJECT)).toMatchObject({ content: 'cloud-v2', revision: 2 });
    expect(await getLocalSessionIdentityProfile('project', overrideKey)).toMatchObject({ content: 'machine-a-local-override' });

    // Stale cloud PUSH (older updatedAt) must be ignored
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      content: 'cloud-stale-v0',
      contentHash: 'h-v0',
      revision: 1,
      updatedAt: 500,
    });
    expect(await getLocalSessionIdentityProfile('project', CANONICAL_PROJECT)).toMatchObject({ content: 'cloud-v2', revision: 2 });

    // Clearing local override immediately reveals cloud-v2 without modifying cloud
    await removeLocalSessionIdentityProfile('project', overrideKey);
    expect(reports).toHaveLength(0);
    const restored = await getEffectiveSessionIdentityProfiles(
      { projectKey: CANONICAL_PROJECT, sessionKey: 'srv-1:deck_imcodes_brain' },
      { endpoint: { serverId: 'srv-1', workerUrl: 'http://localhost', token: 'tok' } },
    );
    expect(restored.status).toBe('ok');
    if (restored.status === 'ok') {
      expect(restored.profiles.map((p) => [p.scope, p.content])).toEqual([
        ['project', 'cloud-v2'],
      ]);
    }
  });

  it('truncates legacy >100k content safely on cloud PUSH and MIGRATE_RESPONSE without breaking surrogate pairs', async () => {
    const oversized = `${'a'.repeat(99_999)}😀😀`;
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      content: oversized,
      contentHash: 'orig-oversized-hash',
      revision: 3,
      updatedAt: 3000,
    });
    const pushed = await getLocalSessionIdentityProfile('project', CANONICAL_PROJECT);
    expect(pushed).not.toBeNull();
    expect(sessionIdentityContentLength(pushed!.content)).toBe(SESSION_IDENTITY_PROJECT_MAX_CHARS);
    expect(pushed!.content.isWellFormed()).toBe(true);

    // Non-canonical / local:* pushes must be dropped safely
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: sessionIdentityLocalProjectOverrideKey('srv-1', CANONICAL_PROJECT),
      content: 'forged-local',
      revision: 1,
      updatedAt: 4000,
    });
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: 'tmp',
      content: 'forged-tmp',
      revision: 1,
      updatedAt: 4000,
    });
    expect(await getLocalSessionIdentityProfile('project', 'tmp')).toBeNull();

    // Migrate response also truncates legacy >100k project row cleanly
    const sent: Array<Record<string, unknown>> = [];
    await handleSessionIdentityMigrateResponse(
      {
        rows: [
          {
            scope: 'project',
            scopeKey: 'github.com/other/repo',
            content: '中'.repeat(100_020),
            contentHash: 'legacy-100k-plus',
            revision: 4,
            updatedAt: 4000,
          },
        ],
      },
      { send: (msg: Record<string, unknown>) => { sent.push(msg); return true; } } as never,
    );
    const migrated = await getLocalSessionIdentityProfile('project', 'github.com/other/repo');
    expect(migrated).not.toBeNull();
    expect(sessionIdentityContentLength(migrated!.content)).toBe(SESSION_IDENTITY_PROJECT_MAX_CHARS);
  });

  it('sends demand-filtered PROJECT_SYNC_REQUEST for active canonical projects only (never local overrides or stopped/non-git)', async () => {
    await putLocalSessionIdentityProfileExact({
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      content: 'synced-cloud',
      contentHash: 'cloud-hash-1',
      revision: 2,
      updatedAt: 1000,
      source: 'web',
    });
    await putLocalSessionIdentityProfileExact({
      scope: 'project',
      scopeKey: sessionIdentityLocalProjectOverrideKey('srv-1', CANONICAL_PROJECT),
      content: 'local-override',
      contentHash: 'local-hash-should-not-report',
      revision: 9,
      updatedAt: 1000,
      source: 'mcp',
    });
    await putLocalSessionIdentityProfileExact({
      scope: 'project',
      scopeKey: 'tmp',
      content: 'non-git-tmp',
      contentHash: 'tmp-hash',
      revision: 1,
      updatedAt: 1000,
      source: 'mcp',
    });

    const sent: Array<Record<string, unknown>> = [];
    const serverLink = { send: (msg: Record<string, unknown>) => { sent.push(msg); return true; } };

    await requestProjectIdentitySync(serverLink, {
      listLocalSessions: () => [
        makeSession({ name: 'deck_imcodes_brain', state: 'idle' }),
        makeSession({
          name: 'deck_tmp_brain',
          projectName: 'tmp',
          state: 'running',
          contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: 'local/deadbeef1234' },
        }),
        makeSession({
          name: 'deck_stopped_repo_brain',
          state: 'stopped',
          contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: 'github.com/im4codes/stopped' },
        }),
      ],
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      projects: [
        { scopeKey: CANONICAL_PROJECT, contentHash: 'cloud-hash-1', revision: 2 },
      ],
    });

    // Already synced in this link epoch -> no duplicate sync
    maybeSyncCanonicalProjectForSession(makeSession(), serverLink);
    expect(sent).toHaveLength(1);

    // Seed real session store inside stubbed IMCODES_HOME and trigger maybeSyncCanonicalProjectForSession for a brand-new repo
    const newRepoSession = makeSession({
      name: 'deck_new_brain',
      projectName: 'newrepo',
      contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: 'github.com/im4codes/newrepo' },
    });
    upsertSession(makeSession());
    upsertSession(newRepoSession);
    maybeSyncCanonicalProjectForSession(newRepoSession, serverLink);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST,
      incremental: true,
      projects: [{ scopeKey: 'github.com/im4codes/newrepo' }],
    });
  });

  it('enforces cloud revision watermarks on delete/recreate/stale PUSH and excludes non-canonical projects from migration', async () => {
    // Delete tombstone watermark (rev 5) blocks stale older live PUSH (rev 4 even with higher local updatedAt)
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      content: 'v4-initial',
      revision: 4,
      updatedAt: 1000,
    });
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      deleted: true,
      revision: 5,
      updatedAt: 2000,
    });
    expect(await getLocalSessionIdentityProfile('project', CANONICAL_PROJECT)).toBeNull();

    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      content: 'delayed-v4-stale',
      revision: 4,
      updatedAt: 9_999_999_999,
    });
    expect(await getLocalSessionIdentityProfile('project', CANONICAL_PROJECT)).toBeNull();

    // Recreate at rev 6 succeeds, and delayed delete rev 5 cannot delete rev 6
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      content: 'recreated-v6',
      revision: 6,
      updatedAt: 3000,
    });
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      deleted: true,
      revision: 5,
      updatedAt: 9_999_999_999,
    });
    expect(await getLocalSessionIdentityProfile('project', CANONICAL_PROJECT)).toMatchObject({
      content: 'recreated-v6',
      revision: 6,
    });

    // Migration only proposes canonical projects (never tmp / local/*)
    upsertSession(makeSession({ name: 'deck_tmp_mig', projectName: 'tmp', contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: 'local/abcd' } }));
    upsertSession(makeSession({ name: 'deck_canon_mig' }));
    const sentMig: Array<Record<string, unknown>> = [];
    await requestSessionIdentityMigration({ send: (msg: Record<string, unknown>) => { sentMig.push(msg); return true; } } as never);
    const migReq = sentMig.find((m) => m.type === SESSION_IDENTITY_WS.MIGRATE_REQUEST) as {
      candidates: Array<{ scope: string; scopeKey: string }>;
    };
    const projectCandidates = migReq.candidates.filter((c) => c.scope === 'project').map((c) => c.scopeKey);
    expect(projectCandidates).toEqual([CANONICAL_PROJECT]);
  });

  it('revokes subscriptions on empty active snapshot, chunks >256 active projects, and truncates SESSION/USER >100K sync cleanly', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const serverLink = { send: (msg: Record<string, unknown>) => { sent.push(msg); return true; } };
    const many = Array.from({ length: SESSION_IDENTITY_SYNC_MAX_PROFILES + 1 }, (_, i) => makeSession({
      name: `deck_repo_${i}_brain`,
      projectName: `repo-${i}`,
      contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: `github.com/im4codes/repo-${i}` },
    }));

    await requestProjectIdentitySync(serverLink, { listLocalSessions: () => many });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST, chunkIndex: 0, totalChunks: 2 });
    expect((sent[0]!.projects as unknown[])).toHaveLength(SESSION_IDENTITY_SYNC_MAX_PROFILES);
    expect(sent[1]).toMatchObject({ type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST, chunkIndex: 1, totalChunks: 2 });
    expect((sent[1]!.projects as unknown[])).toHaveLength(1);

    // Stopping all sessions -> syncActiveProjectSubscriptions emits empty snapshot [] to revoke
    await syncActiveProjectSubscriptions(serverLink, { listLocalSessions: () => [] });
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({ type: SESSION_IDENTITY_WS.PROJECT_SYNC_REQUEST, projects: [] });

    // Oversized SESSION migration confirms with originalContentHash while truncating local stored copy
    const sentConfirm: Array<Record<string, unknown>> = [];
    await handleSessionIdentityMigrateResponse(
      {
        rows: [
          {
            scope: 'session',
            scopeKey: 'srv-1:deck_oversized_brain',
            content: 's'.repeat(SESSION_IDENTITY_SESSION_MAX_CHARS + 50),
            contentHash: 'truncated-or-legacy-hash',
            originalContentHash: 'orig-session-hash-100k-plus',
            revision: 3,
            updatedAt: 5000,
          },
        ],
      },
      { send: (msg: Record<string, unknown>) => { sentConfirm.push(msg); return true; } } as never,
    );
    const localSess = await getLocalSessionIdentityProfile('session', 'srv-1:deck_oversized_brain');
    expect(sessionIdentityContentLength(localSess!.content)).toBe(SESSION_IDENTITY_SESSION_MAX_CHARS);
    expect(sentConfirm[0]).toEqual({
      type: SESSION_IDENTITY_WS.MIGRATE_CONFIRM,
      confirmed: [{ scope: 'session', scopeKey: 'srv-1:deck_oversized_brain', contentHash: 'orig-session-hash-100k-plus' }],
    });

    // Oversized USER push truncates cleanly without breaking unicode
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: `${'u'.repeat(SESSION_IDENTITY_USER_MAX_CHARS - 1)}😀😀`,
      contentHash: 'orig-user-hash',
      revision: 2,
      updatedAt: 6000,
    });
    const localUser = await getLocalSessionIdentityProfile('user', '');
    expect(sessionIdentityContentLength(localUser!.content)).toBe(SESSION_IDENTITY_USER_MAX_CHARS);
    expect(localUser!.content.isWellFormed()).toBe(true);
  });

  it('Round3 P0#1 counterexample: delayed MIGRATE_RESPONSE cannot resurrect a project deleted by PUSH even across daemon store reload', async () => {
    const overrideKey = sessionIdentityLocalProjectOverrideKey('srv-1', CANONICAL_PROJECT);
    await putLocalSessionIdentityProfile({
      scope: 'project',
      scopeKey: overrideKey,
      content: 'preserve-local-override',
      source: 'mcp',
    });

    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      content: 'old-v4',
      revision: 4,
      updatedAt: 1000,
    });
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: CANONICAL_PROJECT,
      deleted: true,
      revision: 5,
      updatedAt: 2000,
    });
    expect(await getLocalSessionIdentityProfile('project', CANONICAL_PROJECT)).toBeNull();

    // Simulate daemon restart: reset in-memory SQLite handle so persisted watermark reloads from SQLite disk
    resetIdentityStoreCacheForTests();

    const sentConfirm: Array<Record<string, unknown>> = [];
    await handleSessionIdentityMigrateResponse(
      {
        rows: [
          {
            scope: 'project',
            scopeKey: CANONICAL_PROJECT,
            content: 'old-v4-from-stale-migrate',
            contentHash: 'hash-old-v4',
            revision: 4,
            updatedAt: 9_999_999_999,
          },
        ],
      },
      { send: (msg: Record<string, unknown>) => { sentConfirm.push(msg); return true; } } as never,
    );

    expect(await getLocalSessionIdentityProfile('project', CANONICAL_PROJECT)).toBeNull();
    expect(sentConfirm).toHaveLength(0);
    expect(await getLocalSessionIdentityProfile('project', overrideKey)).toMatchObject({
      content: 'preserve-local-override',
    });
  });

  it('Round4 P0 counterexample: PUSH and MIGRATE_RESPONSE strip protected CloudDocs before SQLite write, recompute stored hash, and preserve watermark on protected-only updates', async () => {
    const pushProject = 'github.com/im4codes/strip-push';
    const migrateProject = 'github.com/im4codes/strip-migrate';
    const onlySecretProject = 'github.com/im4codes/strip-only-secret';

    const mixedPushContent = 'plain rule push\n[CloudDoc: Salary | id=cdoc_secret] Confidential salary bands';
    const mixedMigrateContent = 'plain rule migrate\n<imcodes-cloud-doc-context docId="cdoc_3">Secret spec</imcodes-cloud-doc-context>';
    const rawPushHash = createHash('sha256').update(mixedPushContent, 'utf8').digest('hex');
    const rawMigrateHash = createHash('sha256').update(mixedMigrateContent, 'utf8').digest('hex');
    const expectedPlainPushHash = createHash('sha256').update('plain rule push', 'utf8').digest('hex');
    const expectedPlainMigrateHash = createHash('sha256').update('plain rule migrate', 'utf8').digest('hex');

    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: pushProject,
      content: mixedPushContent,
      contentHash: rawPushHash,
      revision: 3,
      updatedAt: 3000,
    });

    const sentConfirm: Array<Record<string, unknown>> = [];
    await handleSessionIdentityMigrateResponse(
      {
        rows: [
          {
            scope: 'project',
            scopeKey: migrateProject,
            content: mixedMigrateContent,
            contentHash: rawMigrateHash,
            originalContentHash: rawMigrateHash,
            revision: 4,
            updatedAt: 4000,
          },
        ],
      },
      { send: (msg: Record<string, unknown>) => { sentConfirm.push(msg); return true; } } as never,
    );
    expect(sentConfirm[0]).toEqual({
      type: SESSION_IDENTITY_WS.MIGRATE_CONFIRM,
      confirmed: [{ scope: 'project', scopeKey: migrateProject, contentHash: rawMigrateHash }],
    });

    // Only-protected content removes any prior copy and advances watermark so stale versions never resurrect
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: onlySecretProject,
      content: 'prior plain content',
      revision: 1,
      updatedAt: 1000,
    });
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: onlySecretProject,
      content: '[CloudDoc: Only Secret | id=cdoc_only] Secret Only Body',
      revision: 2,
      updatedAt: 2000,
    });

    // Simulate restart and replay stale rev 1 -> must NOT resurrect prior plain content
    resetIdentityStoreCacheForTests();
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'project',
      scopeKey: onlySecretProject,
      content: 'stale rev 1 resurrection',
      revision: 1,
      updatedAt: 9_999_999_999,
    });

    // Inspect RAW SQLite disk rows directly (bypassing read-time sanitization)
    resetIdentityStoreCacheForTests();
    const rawDb = new DatabaseSync(localSessionIdentityDbPath(), { readOnly: true });
    try {
      const pushRow = rawDb.prepare(
        `SELECT content, content_hash FROM session_identity_profiles WHERE scope = 'project' AND scope_key = ?`,
      ).get(pushProject) as { content: string; content_hash: string } | undefined;
      expect(pushRow?.content).toBe('plain rule push');
      expect(pushRow?.content_hash).toBe(expectedPlainPushHash);

      const migrateRow = rawDb.prepare(
        `SELECT content, content_hash FROM session_identity_profiles WHERE scope = 'project' AND scope_key = ?`,
      ).get(migrateProject) as { content: string; content_hash: string } | undefined;
      expect(migrateRow?.content).toBe('plain rule migrate');
      expect(migrateRow?.content_hash).toBe(expectedPlainMigrateHash);

      const onlySecretRow = rawDb.prepare(
        `SELECT content FROM session_identity_profiles WHERE scope = 'project' AND scope_key = ?`,
      ).get(onlySecretProject);
      expect(onlySecretRow).toBeUndefined();

      const wmRow = rawDb.prepare(
        `SELECT value FROM session_identity_meta WHERE key = ?`,
      ).get(`project_cloud_rev:${onlySecretProject}`) as { value: string } | undefined;
      expect(wmRow?.value).toBe('2');
    } finally {
      rawDb.close();
    }
  });
});
