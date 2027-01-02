import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';
import {
  getLocalSessionIdentityProfile,
  localSessionIdentityDbPath,
  putLocalSessionIdentityProfileExact,
  removeLocalSessionIdentityProfile,
  resetIdentityStoreCacheForTests,
  setSessionIdentityReportSender,
} from '../../src/daemon/session-identity-local-store.js';
import {
  resetSessionIdentityResolverCacheForTests,
  resolveEffectiveIdentities,
} from '../../src/daemon/session-identity-resolver.js';
import {
  handleSessionIdentityPush,
  resetPlainUserPushWatermark,
  resetUserPushWatermarkForTests,
} from '../../src/daemon/session-identity-server-sync.js';
import {
  __resetSharedMemoryAclStateForTests,
  getSharedMemoryAclEpoch,
  invalidateSharedMemoryAcl,
} from '../../src/daemon/shared-context-acl-state.js';
import * as sessionIdentitySync from '../../src/daemon/session-identity-sync.js';
import { getSession, listSessions, removeSession, upsertSession } from '../../src/store/session-store.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

function makeHome(): string {
  return mkdtempSync(join(tmpdir(), 'imcodes-user-sync-test-'));
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('cross-machine plain personal USER identity push sync with ACL epoch watermark', () => {
  let home = '';

  beforeEach(() => {
    home = makeHome();
    vi.stubEnv('IMCODES_HOME', home);
    for (const s of listSessions()) removeSession(s.name);
    resetIdentityStoreCacheForTests();
    resetSessionIdentityResolverCacheForTests();
    resetUserPushWatermarkForTests();
    __resetSharedMemoryAclStateForTests();
    setSessionIdentityReportSender(null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const s of listSessions()) removeSession(s.name);
    setSessionIdentityReportSender(null);
    resetIdentityStoreCacheForTests();
    resetSessionIdentityResolverCacheForTests();
    resetUserPushWatermarkForTests();
    __resetSharedMemoryAclStateForTests();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it('persists plain personal USER push when global ACL epoch > 0 and seqBefore > 0 even over higher local source=mcp revision', async () => {
    const syncSpy = vi.spyOn(sessionIdentitySync, 'syncSessionIdentities').mockResolvedValue();

    // Simulate daemon having prior ACL invalidations (global epoch 23)
    invalidateSharedMemoryAcl(23);
    invalidateSharedMemoryAcl(undefined, { actorUserId: 'user-a', scope: 'project_shared', enterpriseId: 'ent-1' });
    expect(getSharedMemoryAclEpoch()).toBe(23);

    // Seed stale local source='mcp' row with numerically higher per-machine revision (25)
    await putLocalSessionIdentityProfileExact({
      scope: 'user',
      scopeKey: '',
      content: 'stale local mcp rule',
      contentHash: sha256('stale local mcp rule'),
      revision: 25,
      updatedAt: 9_999,
      source: 'mcp',
    });

    // Server sends plain personal push (no aclEpoch, no authorizedSessionNames, no protected entries) at rev 9
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'fresh server personal rule',
      contentHash: sha256('fresh server personal rule'),
      revision: 9,
      updatedAt: 1_000,
    });

    const stored = await getLocalSessionIdentityProfile('user', '');
    expect(stored).toMatchObject({
      content: 'fresh server personal rule',
      contentHash: sha256('fresh server personal rule'),
      revision: 9,
      updatedAt: 1_000,
      source: 'web',
    });
    expect(syncSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects out-of-order delayed plain USER pushes and resets watermark after delete so recreated rev 1 is accepted', async () => {
    vi.spyOn(sessionIdentitySync, 'syncSessionIdentities').mockResolvedValue();
    invalidateSharedMemoryAcl(12);

    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'rev-9',
      contentHash: sha256('rev-9'),
      revision: 9,
      updatedAt: 9_000,
    });
    // Older revision rejected even with newer updatedAt
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'delayed-rev-8',
      contentHash: sha256('delayed-rev-8'),
      revision: 8,
      updatedAt: 99_999,
    });
    // Equal revision with older updatedAt rejected
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'delayed-rev-9-older',
      contentHash: sha256('delayed-rev-9-older'),
      revision: 9,
      updatedAt: 8_999,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: 'rev-9',
      revision: 9,
      updatedAt: 9_000,
    });

    // Delete sets tombstone at rev 10; stale pre-delete rev 1 is rejected while monotonic rev 11 is accepted.
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      deleted: true,
      revision: 10,
      updatedAt: 10_000,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toBeNull();

    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'stale-rev-1',
      contentHash: sha256('stale-rev-1'),
      revision: 1,
      updatedAt: 11_000,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toBeNull();

    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'recreated-rev-11',
      contentHash: sha256('recreated-rev-11'),
      revision: 11,
      updatedAt: 11_500,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: 'recreated-rev-11',
      revision: 11,
      updatedAt: 11_500,
      source: 'web',
    });
  });

  it('resets plain USER push watermark after local delete even when server does not echo a delete frame', async () => {
    vi.spyOn(sessionIdentitySync, 'syncSessionIdentities').mockResolvedValue();
    const sentReports: Array<Record<string, unknown>> = [];
    setSessionIdentityReportSender(async (msg) => {
      sentReports.push(msg as Record<string, unknown>);
      return {
        type: SESSION_IDENTITY_WS.REPORT_ACK,
        requestId: String((msg as Record<string, unknown>).requestId ?? ''),
        ok: true,
        status: 'saved',
        profile: null,
        deleted: true,
        revision: 10,
        updatedAt: 15_000,
      };
    });
    invalidateSharedMemoryAcl(12);

    // Accept server rev 9 first
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'server-rev-9',
      contentHash: sha256('server-rev-9'),
      revision: 9,
      updatedAt: 9_000,
    });
    // Without deletion, delayed rev 8 is still suppressed
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'stale-rev-8',
      contentHash: sha256('stale-rev-8'),
      revision: 8,
      updatedAt: 10_000,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: 'server-rev-9',
      revision: 9,
    });

    // Clear locally via Web-equivalent path; server excludes originator so NO deleted:true push frame arrives
    await expect(removeLocalSessionIdentityProfile('user', '', { source: 'web' })).resolves.toBe(true);
    expect(sentReports).toEqual([
      expect.objectContaining({ type: SESSION_IDENTITY_WS.USER_REPORT, deleted: true, source: 'web' }),
    ]);
    expect(await getLocalSessionIdentityProfile('user', '')).toBeNull();

    // Peer recreates monotonically at rev 11 (stale rev 1 stays rejected by tombstone rev 10)
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'stale-peer-rev-1',
      contentHash: sha256('stale-peer-rev-1'),
      revision: 1,
      updatedAt: 19_000,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toBeNull();

    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'recreated-from-peer-rev-11',
      contentHash: sha256('recreated-from-peer-rev-11'),
      revision: 11,
      updatedAt: 20_000,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: 'recreated-from-peer-rev-11',
      revision: 11,
      updatedAt: 20_000,
      source: 'web',
    });

    // Subsequent out-of-order delayed frame older than rev 1 is suppressed again
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'stale-rev-1-older-ts',
      contentHash: sha256('stale-rev-1-older-ts'),
      revision: 1,
      updatedAt: 19_999,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: 'recreated-from-peer-rev-11',
      revision: 11,
      updatedAt: 20_000,
    });
  });

  it('resets plain USER push watermark on WS reconnect and drops queued stale writes from previous connection', async () => {
    let releaseFirstSync!: () => void;
    let firstSyncStarted!: () => void;
    const firstSyncStartedPromise = new Promise<void>((resolve) => { firstSyncStarted = resolve; });
    const firstSyncBlockedPromise = new Promise<void>((resolve) => { releaseFirstSync = resolve; });
    let callCount = 0;
    vi.spyOn(sessionIdentitySync, 'syncSessionIdentities').mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        firstSyncStarted();
        await firstSyncBlockedPromise;
      }
    });
    invalidateSharedMemoryAcl(18);

    // 1. Old connection accepts rev 9 (blocks in sync) and queues rev 10 behind it
    const oldRev9 = handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'old-conn-rev-9',
      contentHash: sha256('old-conn-rev-9'),
      revision: 9,
      updatedAt: 9_000,
    });
    await firstSyncStartedPromise;
    const queuedOldRev10 = handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'old-conn-queued-rev-10',
      contentHash: sha256('old-conn-queued-rev-10'),
      revision: 10,
      updatedAt: 10_000,
    });

    // 2. Disconnect & reconnect without restarting daemon (no deleted:true frame replayed)
    resetPlainUserPushWatermark();

    // 3. New connection sends current snapshot rev 1 (recreated while offline)
    const newConnRev1 = handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'new-conn-snapshot-rev-1',
      contentHash: sha256('new-conn-snapshot-rev-1'),
      revision: 1,
      updatedAt: 20_000,
    });

    releaseFirstSync();
    await Promise.all([oldRev9, queuedOldRev10, newConnRev1]);

    // Queued old-conn rev 10 must have been dropped; new-conn rev 1 snapshot must win
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: 'new-conn-snapshot-rev-1',
      revision: 1,
      updatedAt: 20_000,
      source: 'web',
    });

    // 4. Subsequent delayed older push on the SAME new connection is still rejected
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'delayed-new-conn-rev-1-older',
      contentHash: sha256('delayed-new-conn-rev-1-older'),
      revision: 1,
      updatedAt: 19_999,
    });
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'delayed-new-conn-rev-0',
      contentHash: sha256('delayed-new-conn-rev-0'),
      revision: 0,
      updatedAt: 99_999,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: 'new-conn-snapshot-rev-1',
      revision: 1,
      updatedAt: 20_000,
    });

    // 5. Next higher revision on the new connection applies normally
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'new-conn-rev-2',
      contentHash: sha256('new-conn-rev-2'),
      revision: 2,
      updatedAt: 21_000,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: 'new-conn-rev-2',
      revision: 2,
      updatedAt: 21_000,
    });
  });

  it('ignores empty and whitespace-only plain USER pushes without wiping saved rules or advancing watermark', async () => {
    const syncSpy = vi.spyOn(sessionIdentitySync, 'syncSessionIdentities').mockResolvedValue();
    invalidateSharedMemoryAcl(15);

    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'keep my personal rule',
      contentHash: sha256('keep my personal rule'),
      revision: 9,
      updatedAt: 9_000,
    });
    expect(syncSpy).toHaveBeenCalledTimes(1);

    // Empty string at rev 10 must be ignored safely
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: '',
      contentHash: sha256(''),
      revision: 10,
      updatedAt: 10_000,
    });
    // Whitespace-only string at rev 11 must be ignored safely
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: '   \n\t\r\n  ',
      contentHash: sha256('   \n\t\r\n  '),
      revision: 11,
      updatedAt: 11_000,
    });

    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: 'keep my personal rule',
      contentHash: sha256('keep my personal rule'),
      revision: 9,
      updatedAt: 9_000,
      source: 'web',
    });
    expect(syncSpy).toHaveBeenCalledTimes(1);

    // Because watermark stayed at rev 9, a valid rev 10 push must still be accepted
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'valid-rev-10',
      contentHash: sha256('valid-rev-10'),
      revision: 10,
      updatedAt: 12_000,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: 'valid-rev-10',
      revision: 10,
      updatedAt: 12_000,
      source: 'web',
    });
    expect(syncSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps protected CloudDoc ACL invariants intact: plain push does not wipe active overlay, and un-epoched protected/target pushes stay rejected', async () => {
    vi.spyOn(sessionIdentitySync, 'syncSessionIdentities').mockResolvedValue();
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const rawBody = typeof init?.body === 'string' ? JSON.parse(init.body) as {
        targets?: Array<{ sessionName: string; sessionInstanceId?: string; runtimeEpoch?: string; actorKind?: string; actorUserId?: string | null }>;
      } : {};
      const reqTargets = Array.isArray(rawBody.targets) ? rawBody.targets : [];
      return new Response(JSON.stringify({
        allowedDocIds: ['cdoc_1'],
        authorizedSessionNames: ['sess-auth'],
        aclEpoch: 5,
        targets: reqTargets.map((t) => ({
          serverId: 'srv-1',
          sessionName: t.sessionName,
          ...(t.sessionInstanceId !== undefined ? { sessionInstanceId: t.sessionInstanceId } : {}),
          ...(t.runtimeEpoch !== undefined ? { runtimeEpoch: t.runtimeEpoch } : {}),
          ...(t.actorKind !== undefined ? { actorKind: t.actorKind } : {}),
          actorUserId: t.actorUserId ?? 'owner-1',
          aclEpoch: 5,
          authorized: t.sessionName === 'sess-auth',
          allowedDocIds: ['cdoc_1'],
        })),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'tok-1',
    }));

    upsertSession({
      name: 'sess-auth',
      projectName: 'p',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: '/tmp/p',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'epoch-1',
      contextNamespace: { scope: 'org_shared', enterpriseId: 'ent-1', projectId: 'p1' },
    });
    const rec = getSession('sess-auth')!;
    const targetRef = {
      name: 'sess-auth',
      sessionInstanceId: rec.sessionInstanceId,
      runtimeEpoch: rec.runtimeEpoch,
      contextNamespace: { enterpriseId: 'ent-1', projectId: 'p1' },
    };

    invalidateSharedMemoryAcl(5);

    // 1. Accepted epoch-bearing push establishes active protected overlay
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'Base v5\n[CloudDoc: Doc 1 | id=cdoc_1] Protected Secret V5',
      contentHash: sha256('Base v5\n[CloudDoc: Doc 1 | id=cdoc_1] Protected Secret V5'),
      revision: 5,
      updatedAt: 500,
      aclEpoch: 5,
      authorizedSessionNames: ['sess-auth'],
    });
    const before = await resolveEffectiveIdentities([targetRef], {
      boundServerId: async () => 'srv-1',
    });
    expect(before.get('sess-auth')?.prompt).toContain('Protected Secret V5');

    // 2. Un-epoched push WITH protected entries / authorizedSessionNames MUST remain rejected
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'Bad NoEpoch\n[CloudDoc: Doc 1 | id=cdoc_1] Stale NoEpoch Body',
      contentHash: sha256('bad'),
      revision: 6,
      updatedAt: 600,
      authorizedSessionNames: ['sess-auth'],
    });
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'Bad Entries',
      contentHash: sha256('bad-entries'),
      revision: 6,
      updatedAt: 601,
      protectedCloudDocEntries: [{ docId: 'cdoc_1', text: 'Forged Entry Secret' }],
    });
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'Stale Epoch',
      contentHash: sha256('stale-epoch'),
      revision: 99,
      updatedAt: 99_999,
      aclEpoch: 4,
      authorizedSessionNames: ['sess-auth'],
    });

    const afterRejected = await resolveEffectiveIdentities([targetRef], {
      boundServerId: async () => 'srv-1',
    });
    expect(afterRejected.get('sess-auth')?.prompt).not.toContain('Stale NoEpoch Body');
    expect(afterRejected.get('sess-auth')?.prompt).not.toContain('Forged Entry Secret');
    expect(afterRejected.get('sess-auth')?.prompt).toContain('Protected Secret V5');

    // 3. Plain personal push at rev 7 updates plain <user> row WITHOUT wiping active overlay
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'Updated Plain Base v7',
      contentHash: sha256('Updated Plain Base v7'),
      revision: 7,
      updatedAt: 700,
    });

    const afterPlain = await resolveEffectiveIdentities([targetRef], {
      boundServerId: async () => 'srv-1',
    });
    expect(afterPlain.get('sess-auth')?.prompt).toContain('Updated Plain Base v7');
    expect(afterPlain.get('sess-auth')?.prompt).toContain('Protected Secret V5');

    // Raw SQLite row contains ONLY plain content (never protected CloudDoc secret)
    resetIdentityStoreCacheForTests();
    const rawDb = new DatabaseSync(localSessionIdentityDbPath(), { readOnly: true });
    try {
      const row = rawDb.prepare(
        `SELECT content FROM session_identity_profiles WHERE scope = 'user' AND scope_key = ''`,
      ).get() as { content: string } | undefined;
      expect(row?.content).toBe('Updated Plain Base v7');
    } finally {
      rawDb.close();
    }
  });

  it('serializes concurrent USER pushes/deletes cleanly and ignores malformed non-finite revision/updatedAt', async () => {
    const appliedOrder: string[] = [];
    vi.spyOn(sessionIdentitySync, 'syncSessionIdentities').mockImplementation(async () => {
      const cur = await getLocalSessionIdentityProfile('user', '');
      appliedOrder.push(cur?.content ?? '<deleted>');
    });
    invalidateSharedMemoryAcl(3);

    await Promise.all([
      handleSessionIdentityPush({
        type: SESSION_IDENTITY_WS.PUSH,
        scope: 'user',
        content: 'first-rev-1',
        contentHash: sha256('first-rev-1'),
        revision: 1,
        updatedAt: 100,
      }),
      handleSessionIdentityPush({
        type: SESSION_IDENTITY_WS.PUSH,
        scope: 'user',
        content: 'second-rev-2',
        contentHash: sha256('second-rev-2'),
        revision: 2,
        updatedAt: 200,
      }),
      handleSessionIdentityPush({
        type: SESSION_IDENTITY_WS.PUSH,
        scope: 'user',
        content: 'delayed-rev-1',
        contentHash: sha256('delayed-rev-1'),
        revision: 1,
        updatedAt: 999,
      }),
      handleSessionIdentityPush({
        type: SESSION_IDENTITY_WS.PUSH,
        scope: 'user',
        content: 'nan-rev',
        contentHash: sha256('nan-rev'),
        revision: Number.NaN,
        updatedAt: 500,
      }),
      handleSessionIdentityPush({
        type: SESSION_IDENTITY_WS.PUSH,
        scope: 'user',
        content: 'inf-ts',
        contentHash: sha256('inf-ts'),
        revision: 99,
        updatedAt: Number.POSITIVE_INFINITY,
      }),
    ]);

    expect(appliedOrder).toEqual(['first-rev-1', 'second-rev-2']);
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: 'second-rev-2',
      revision: 2,
      updatedAt: 200,
    });
  });
});
