import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getLocalSessionIdentityProfile,
  listLocalSessionIdentityHistory,
  putLocalSessionIdentityProfile,
  removeLocalSessionIdentityProfile,
  removeSessionIdentitiesForSession,
  resetIdentityStoreCacheForTests,
  setSessionIdentityReportSender,
} from '../../src/daemon/session-identity-local-store.js';
import { handleSessionIdentityLocalRequest } from '../../src/daemon/session-identity-server-sync.js';
import {
  cancelAllPendingSessionIdentityReportAcks,
  resolveSessionIdentityReportAck,
  sendSessionIdentityReportWithAck,
} from '../../src/daemon/session-identity-report-rpc.js';
import {
  clearSessionIdentityProfile,
  setSessionIdentityProfile,
} from '../../src/daemon/session-identity-mcp-client.js';
import { createMemoryMcpToolHandlers, type McpRuntimeCaller } from '../../src/daemon/memory-mcp-tools.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { SESSION_IDENTITY_GUARD_ERROR } from '../../shared/session-identity-guard.js';
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';
import { setDaemonCliControlEnabled, resetDaemonCliControlState } from '../../src/daemon/cli-control-state.js';

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

describe('daemon session identity history, CAS healing, and MCP clear guards', () => {
  const home = mkdtempSync(join(tmpdir(), 'imcodes-id-hist-cas-'));
  const canonicalProject = 'github.com/im4codes/imcodes';

  beforeEach(async () => {
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    resetDaemonCliControlState();
    setDaemonCliControlEnabled(true, { sharedHost: false });
    await rm(home, { recursive: true, force: true });
  });

  afterEach(async () => {
    cancelAllPendingSessionIdentityReportAcks();
    setSessionIdentityReportSender(null);
    resetDaemonCliControlState();
    resetIdentityStoreCacheForTests();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it('requires exact expectedContentHash and substantive clearReview for MCP clear on non-empty user/project/session while allowing pair and localOverride', async () => {
    const caller: McpRuntimeCaller = {
      sessionName: 'deck_proj_brain',
      namespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProject },
    };
    const brain = {
      name: 'deck_proj_brain',
      projectName: 'proj',
      projectDir: home,
      role: 'brain',
      state: 'running',
      agentType: 'claude-code-sdk',
      contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProject },
    };
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => [brain as never] },
      identityOptions: { endpoint: { serverId: 'srv-1', workerUrl: 'http://localhost', token: 'tok' } },
      applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
    });

    // Seed non-empty user and synced project locally.
    const userSeed = await putLocalSessionIdentityProfile({
      scope: 'user',
      scopeKey: '',
      content: 'Important global rule for production migrations.',
      source: 'web',
      skipReport: true,
    });
    const projSeed = await putLocalSessionIdentityProfile({
      scope: 'project',
      scopeKey: canonicalProject,
      content: 'Important shared repo deployment policy.',
      source: 'web',
      skipReport: true,
    });

    // Missing expectedContentHash rejected.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
      identityScope: 'user',
    })).resolves.toMatchObject({
      status: 'error',
      code: SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED,
      currentContentHash: userSeed.contentHash,
    });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
      identityScope: 'project',
    })).resolves.toMatchObject({
      status: 'error',
      code: SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED,
      currentContentHash: projSeed.contentHash,
    });

    // Filler clearReason rejected.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
      identityScope: 'user',
      expectedContentHash: userSeed.contentHash,
      clearReason: '清空',
      previousContentReview: 'old',
    })).resolves.toMatchObject({
      status: 'error',
      code: SESSION_IDENTITY_GUARD_ERROR.CLEAR_CONFIRMATION_REQUIRED,
    });

    // Valid expectedContentHash + substantive clearReason + previousContentReview succeeds and snapshots history.
    setSessionIdentityReportSender((report) => ({
      type: SESSION_IDENTITY_WS.REPORT_ACK,
      requestId: String(report.requestId ?? ''),
      ok: true,
      status: 'saved',
      profile: null,
    }));
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
      identityScope: 'project',
      expectedContentHash: projSeed.contentHash,
      clearReason: 'Project repository rules are being migrated to a new canonical repo identity',
      previousContentReview: 'Previously contained shared repo deployment policy only',
    })).resolves.toMatchObject({ status: 'ok', deleted: true });
    const projHist = await listLocalSessionIdentityHistory('project', canonicalProject);
    expect(projHist[0]?.action).toBe('before_delete');
    expect(projHist[0]?.changeSummary).toContain('Clear reason:');

    // localOverride remains exempt from reflection requirement.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'project',
      localOverride: true,
      content: 'Local machine override only',
    })).resolves.toMatchObject({ status: 'ok', saved: true, localOverride: true });

    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
      identityScope: 'project',
      localOverride: true,
    })).resolves.toMatchObject({ status: 'ok', deleted: true, localOverride: true });

    await expect(clearSessionIdentityProfile('user', '')).resolves.toMatchObject({
      status: 'error',
      code: SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED,
    });
  });

  it('heals stale local SQLite on server CAS conflict without returning fake saved:true', async () => {
    const serverContent = 'Server authoritative v5 rule';
    const serverProfile = {
      scope: 'user' as const,
      scopeKey: '',
      content: serverContent,
      contentHash: sha256(serverContent),
      revision: 5,
      updatedAt: 5000,
      source: 'web' as const,
    };

    // Seed stale local user copy (skipReport).
    await putLocalSessionIdentityProfile({
      scope: 'user',
      scopeKey: '',
      content: 'Old local v1 rule',
      source: 'web',
      skipReport: true,
    });

    setSessionIdentityReportSender((report) => ({
      type: SESSION_IDENTITY_WS.REPORT_ACK,
      requestId: String(report.requestId ?? ''),
      ok: false,
      status: 'conflict',
      code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
      error: 'Identity conflict on user profile',
      profile: serverProfile,
    }));

    const res = await setSessionIdentityProfile({
      scope: 'user',
      scopeKey: '',
      content: 'Old local v1 rule\nAdded offline rule',
    });
    expect(res).toMatchObject({
      status: 'error',
      reason: 'revision_conflict',
      code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
      currentContentHash: serverProfile.contentHash,
    });

    // Local SQLite must now match authoritative server v5.
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({
      content: serverContent,
      contentHash: serverProfile.contentHash,
      revision: 5,
    });
  });

  it('fails closed on offline user writes and marks offline canonical project writes cloudSynced=false', async () => {
    setSessionIdentityReportSender(() => null);

    await expect(putLocalSessionIdentityProfile({
      scope: 'user',
      scopeKey: '',
      content: 'Should not persist offline',
      source: 'mcp',
    })).rejects.toMatchObject({ code: SESSION_IDENTITY_GUARD_ERROR.CLOUD_SYNC_UNAVAILABLE });
    expect(await getLocalSessionIdentityProfile('user', '')).toBeNull();

    const projSaved = await putLocalSessionIdentityProfile({
      scope: 'project',
      scopeKey: canonicalProject,
      content: 'Guarded local project write',
      source: 'mcp',
    });
    expect(projSaved.cloudSynced).toBe(false);
    expect(await getLocalSessionIdentityProfile('project', canonicalProject)).toMatchObject({
      content: 'Guarded local project write',
    });
  });

  it('bounds sendSessionIdentityReportWithAck timeout and resolves correlated ACKs', async () => {
    const okPromise = sendSessionIdentityReportWithAck(
      (payload) => {
        setTimeout(() => {
          resolveSessionIdentityReportAck({
            type: SESSION_IDENTITY_WS.REPORT_ACK,
            requestId: payload.requestId,
            ok: true,
            status: 'unchanged',
            profile: null,
          });
        }, 10);
      },
      { type: SESSION_IDENTITY_WS.USER_REPORT, content: 'x' },
      500,
    );
    await expect(okPromise).resolves.toMatchObject({ ok: true, status: 'unchanged' });

    const timeoutPromise = sendSessionIdentityReportWithAck(() => true, { type: SESSION_IDENTITY_WS.USER_REPORT }, 120);
    await expect(timeoutPromise).resolves.toBeNull();
  });

  it('retains up to 15 unique local history entries and deduplicates A/B jitter without evicting older snapshots', async () => {
    for (let i = 1; i <= 17; i += 1) {
      await putLocalSessionIdentityProfile({
        scope: 'session',
        scopeKey: 'srv-1:deck_hist_brain',
        content: `Rule version ${i}`,
        source: 'web',
      });
    }

    let history = await listLocalSessionIdentityHistory('session', 'srv-1:deck_hist_brain');
    expect(history).toHaveLength(15);

    // Repeat A/B jitter using version 16 (already in history) and live 17; older distinct snapshots stay intact.
    const beforeHashes = new Set(history.map((e) => e.contentHash));
    await putLocalSessionIdentityProfile({
      scope: 'session',
      scopeKey: 'srv-1:deck_hist_brain',
      content: 'Rule version 16',
      source: 'web',
    });
    await putLocalSessionIdentityProfile({
      scope: 'session',
      scopeKey: 'srv-1:deck_hist_brain',
      content: 'Rule version 17',
      source: 'web',
    });

    history = await listLocalSessionIdentityHistory('session', 'srv-1:deck_hist_brain');
    expect(history).toHaveLength(15);
    expect(history[0]?.contentHash).toBeDefined();
    expect(new Set(history.map((e) => e.contentHash))).toContain([...beforeHashes][0]);
    expect(history.length).toBe(15);

    await removeLocalSessionIdentityProfile('session', 'srv-1:deck_hist_brain', { source: 'web' });
    history = await listLocalSessionIdentityHistory('session', 'srv-1:deck_hist_brain');
    expect(history).toHaveLength(15);
    expect(history[0]?.action).toBe('before_delete');
  });

  it('guards session scope via MCP (baseHash, anti-replacement, clear forbidden) while keeping pair exempt and LOCAL_REQUEST history/restore working', async () => {
    const caller: McpRuntimeCaller = {
      sessionName: 'deck_proj_brain',
      namespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProject },
    };
    const brain = {
      name: 'deck_proj_brain',
      projectName: 'proj',
      projectDir: home,
      role: 'brain',
      state: 'running',
      agentType: 'claude-code-sdk',
      contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProject },
    };
    const handlers = createMemoryMcpToolHandlers(caller, {
      sendDeps: { listSessions: () => [brain as never] },
      identityOptions: { endpoint: { serverId: 'srv-1', workerUrl: 'http://localhost', token: 'tok' } },
      applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
    });

    // Empty session slot creation is allowed without expectedContentHash.
    const initialRes = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session',
      content: 'Initial window persona rules for release coordination.',
    }) as { status: string; saved: boolean; profile: { scopeKey: string } };
    expect(initialRes).toMatchObject({ status: 'ok', saved: true });
    const actualSessionKey = initialRes.profile.scopeKey;

    // Non-empty session full overwrite without expectedContentHash fails closed.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session',
      content: 'Completely replaced short text.',
    })).resolves.toMatchObject({ status: 'error', code: SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED });

    // MCP clear on non-empty session scope requires exact expectedContentHash + substantive review.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
      identityScope: 'session',
    })).resolves.toMatchObject({ status: 'error', code: SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED });

    // addRules works losslessly on session scope.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session',
      addRules: ['Keep canary checks enabled before deploy.'],
    })).resolves.toMatchObject({ status: 'ok', saved: true });

    // Non-lossless overwrite with matching hash but no reflection fields fails with REFLECTION_REQUIRED.
    const current = await getLocalSessionIdentityProfile('session', actualSessionKey);
    expect(current).not.toBeNull();
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session',
      expectedContentHash: current!.contentHash,
      content: 'Unrelated replacement.',
    })).resolves.toMatchObject({ status: 'error', code: SESSION_IDENTITY_GUARD_ERROR.REFLECTION_REQUIRED });

    // Even with substantive reflection fields, dropping existing content is blocked by anti-replacement guard.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session',
      expectedContentHash: current!.contentHash,
      content: 'Unrelated replacement.',
      changeReason: 'Attempting to replace window persona rules with a shorter summary',
      keptSummary: 'Tried to summarize release coordination guidance only',
      removedSummary: 'Dropped canary check rule to shorten text',
    })).resolves.toMatchObject({ status: 'error', code: SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED });

    // Non-lossless compress update that keeps core rules with substantive reflection succeeds and records changeSummary in history.
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session',
      expectedContentHash: current!.contentHash,
      mode: 'compress',
      content: 'Initial window persona rules for release coordination.\n- Keep canary checks enabled before deploy.',
      changeReason: 'Normalized bullet formatting for readability without losing meaning',
      keptSummary: 'Kept window persona release coordination and canary check rules',
      removedSummary: 'none',
    })).resolves.toMatchObject({ status: 'ok', saved: true });
    const sessionHistAfterCompress = await listLocalSessionIdentityHistory('session', actualSessionKey);
    expect(sessionHistAfterCompress[0]?.changeSummary).toContain('Reason: Normalized bullet formatting');

    // LOCAL_REQUEST op=history and op=restore proxy local SQLite history and pin oldest entry.
    const sent: Array<Record<string, unknown>> = [];
    const fakeLink = { send: (msg: Record<string, unknown>) => sent.push(msg) } as never;
    await handleSessionIdentityLocalRequest({
      type: SESSION_IDENTITY_WS.LOCAL_REQUEST,
      requestId: 'hist-1',
      op: 'history',
      scope: 'session',
      scopeKey: actualSessionKey,
    }, fakeLink);
    const histResp = sent.pop() as { status: string; entries: Array<{ id: number; preview: string }> };
    expect(histResp.status).toBe('ok');
    expect(histResp.entries.length).toBeGreaterThanOrEqual(1);

    await handleSessionIdentityLocalRequest({
      type: SESSION_IDENTITY_WS.LOCAL_REQUEST,
      requestId: 'restore-1',
      op: 'restore',
      scope: 'session',
      scopeKey: actualSessionKey,
      historyId: histResp.entries[histResp.entries.length - 1]!.id,
    }, fakeLink);
    const restoreResp = sent.find((m) => m.requestId === 'restore-1') as { status: string; restored: boolean; content: string };
    expect(restoreResp).toMatchObject({
      status: 'ok',
      restored: true,
      content: 'Initial window persona rules for release coordination.',
    });

    // Pair scope remains completely exempt from overwrite guard and clear restriction.
    await putLocalSessionIdentityProfile({ scope: 'pair', scopeKey: 'tsk_exempt', content: 'Long initial pair note', source: 'mcp' });
    await expect(putLocalSessionIdentityProfile({ scope: 'pair', scopeKey: 'tsk_exempt', content: 'Short', source: 'mcp' }))
      .resolves.toMatchObject({ content: 'Short' });
    await expect(removeLocalSessionIdentityProfile('pair', 'tsk_exempt')).resolves.toBe(true);

    // Internal session_close cleanup bypasses MCP clear guard.
    await expect(removeSessionIdentitiesForSession('deck_proj_brain')).resolves.toBe(1);
  });

  it('keeps local user identity intact on offline/rejected clear and reports cloudSynced=false on offline project clear', async () => {
    const userSeed = await putLocalSessionIdentityProfile({
      scope: 'user', scopeKey: '', content: 'Critical user policy.', source: 'web', skipReport: true,
    });
    // Offline clear (null ACK) fails closed and keeps local row untouched.
    setSessionIdentityReportSender(() => null);
    await expect(removeLocalSessionIdentityProfile('user', '', {
      source: 'mcp',
      expectedContentHash: userSeed.contentHash,
      clearReason: 'Replacing outdated global policy after account migration',
      previousContentReview: 'Previously contained critical user policy line only',
    })).rejects.toMatchObject({ code: SESSION_IDENTITY_GUARD_ERROR.CLOUD_SYNC_UNAVAILABLE });
    expect((await getLocalSessionIdentityProfile('user', ''))?.content).toBe('Critical user policy.');

    // Server conflict heals local user profile and refuses delete.
    const newerContent = 'Server newer user policy.';
    setSessionIdentityReportSender((report) => ({
      type: SESSION_IDENTITY_WS.REPORT_ACK,
      requestId: String(report.requestId ?? ''),
      ok: false,
      status: 'conflict',
      code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
      profile: {
        scope: 'user', scopeKey: '', content: newerContent, contentHash: sha256(newerContent),
        revision: 5, updatedAt: Date.now(), source: 'web',
      },
      revision: 5,
      deleted: false,
    }));
    await expect(removeLocalSessionIdentityProfile('user', '', {
      source: 'mcp',
      expectedContentHash: userSeed.contentHash,
      clearReason: 'Replacing outdated global policy after account migration',
      previousContentReview: 'Previously contained critical user policy line only',
    })).rejects.toMatchObject({ code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT });
    expect((await getLocalSessionIdentityProfile('user', ''))?.content).toBe(newerContent);

    // Offline canonical project clear remains allowed locally and reports cloudSynced=false.
    const projSeed = await putLocalSessionIdentityProfile({
      scope: 'project', scopeKey: canonicalProject, content: 'Offline clearable repo rule.', source: 'web', skipReport: true,
    });
    setSessionIdentityReportSender(() => null);
    const cleared = await clearSessionIdentityProfile('project', canonicalProject, undefined, {}, projSeed.contentHash, {
      clearReason: 'Retiring deprecated repository identity locally while offline',
      previousContentReview: 'Contained offline clearable repo rule only',
    });
    expect(cleared).toMatchObject({ status: 'ok', deleted: true, cloudSynced: false });
    expect(await getLocalSessionIdentityProfile('project', canonicalProject)).toBeNull();
  });

  it('prevents late ACKs from overwriting newer PUSH versions and handles user tombstone conflict ACKs', async () => {
    const { applyUserCloudSync, applyCanonicalProjectCloudSync } = await import('../../src/daemon/session-identity-local-store.js');
    // Newer PUSH arrives at revision 5.
    await applyUserCloudSync({ deleted: false, revision: 5, updatedAt: 5000, content: 'Newest user rev 5', contentHash: sha256('Newest user rev 5') });
    await applyCanonicalProjectCloudSync({ scopeKey: canonicalProject, deleted: false, revision: 5, updatedAt: 5000, content: 'Newest proj rev 5', contentHash: sha256('Newest proj rev 5') });

    // Late ACK at revision 3 MUST be ignored for both user and project.
    await applyUserCloudSync({ deleted: false, revision: 3, updatedAt: 3000, content: 'Stale user rev 3', contentHash: sha256('Stale user rev 3') });
    await applyCanonicalProjectCloudSync({ scopeKey: canonicalProject, deleted: false, revision: 3, updatedAt: 3000, content: 'Stale proj rev 3', contentHash: sha256('Stale proj rev 3') });
    expect((await getLocalSessionIdentityProfile('user', ''))?.content).toBe('Newest user rev 5');
    expect((await getLocalSessionIdentityProfile('project', canonicalProject))?.content).toBe('Newest proj rev 5');

    // User tombstone ACK at rev 6 clears local copy and rejects stale live rev 6.
    await applyUserCloudSync({ deleted: true, revision: 6, updatedAt: 6000 });
    expect(await getLocalSessionIdentityProfile('user', '')).toBeNull();
    await applyUserCloudSync({ deleted: false, revision: 6, updatedAt: 6001, content: 'Should stay dead', contentHash: sha256('Should stay dead') });
    expect(await getLocalSessionIdentityProfile('user', '')).toBeNull();
  });

  it('caps history strictly at 15 rows on oldest restore and snapshots empty state for undo', async () => {
    const { restoreLocalSessionIdentityFromHistory } = await import('../../src/daemon/session-identity-local-store.js');
    const key = 'srv-1:deck_cap_brain';
    for (let i = 1; i <= 16; i += 1) {
      await putLocalSessionIdentityProfile({ scope: 'session', scopeKey: key, content: `Cap version ${i}`, source: 'web' });
    }
    const before = await listLocalSessionIdentityHistory('session', key);
    expect(before).toHaveLength(15);
    const oldest = before[before.length - 1]!;
    const restored = await restoreLocalSessionIdentityFromHistory('session', key, oldest.id);
    expect(restored.status).toBe('restored');
    const after = await listLocalSessionIdentityHistory('session', key);
    expect(after).toHaveLength(15);

    // Clear completely, restore a saved entry, then verify undo back to cleared state works.
    await removeLocalSessionIdentityProfile('session', key, { source: 'web' });
    expect(await getLocalSessionIdentityProfile('session', key)).toBeNull();
    const afterClear = await listLocalSessionIdentityHistory('session', key);
    const savedEntry = afterClear.find((e) => !e.isDeleted)!;
    const restoredFromEmpty = await restoreLocalSessionIdentityFromHistory('session', key, savedEntry.id);
    expect(restoredFromEmpty.status).toBe('restored');
    const afterRestoreFromEmpty = await listLocalSessionIdentityHistory('session', key);
    expect(afterRestoreFromEmpty[0]?.isDeleted).toBe(true);
    const undone = await restoreLocalSessionIdentityFromHistory('session', key, afterRestoreFromEmpty[0]!.id);
    expect(undone).toMatchObject({ status: 'restored', deleted: true });
    expect(await getLocalSessionIdentityProfile('session', key)).toBeNull();
  });

  it('merges concurrent addRules across two SQLite connections and refuses bulk session overwrite on non-empty sub-sessions', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { localSessionIdentityDbPath } = await import('../../src/daemon/session-identity-local-store.js');
    const { applySessionIdentityAddRules } = await import('../../shared/session-identity-guard.js');
    const key = 'srv-1:deck_conc_brain';
    await putLocalSessionIdentityProfile({ scope: 'session', scopeKey: key, content: 'Base rule.', source: 'web' });

    const dbPath = localSessionIdentityDbPath();
    const connA = new DatabaseSync(dbPath);
    const connB = new DatabaseSync(dbPath);
    connA.exec('PRAGMA busy_timeout = 5000;');
    connB.exec('PRAGMA busy_timeout = 5000;');
    try {
      // Simulate sequential BEGIN IMMEDIATE locking as enforced by putLocalSessionIdentityProfile.
      for (const [conn, rule] of [[connA, 'Rule from A.'], [connB, 'Rule from B.']] as const) {
        conn.exec('BEGIN IMMEDIATE');
        const row = conn.prepare(`SELECT content, revision FROM session_identity_profiles WHERE scope = 'session' AND scope_key = ?`).get(key) as { content: string; revision: number };
        const merged = applySessionIdentityAddRules(row.content, [rule], 'session');
        expect(merged.ok).toBe(true);
        if (merged.ok) {
          conn.prepare(`UPDATE session_identity_profiles SET content = ?, content_hash = ?, revision = ? WHERE scope = 'session' AND scope_key = ?`)
            .run(merged.content, sha256(merged.content), row.revision + 1, key);
        }
        conn.exec('COMMIT');
      }
    } finally {
      connA.close();
      connB.close();
    }
    const finalProfile = await getLocalSessionIdentityProfile('session', key);
    expect(finalProfile?.content).toContain('Rule from A.');
    expect(finalProfile?.content).toContain('Rule from B.');

    // Bulk session overwrite with all:true leaves non-empty sub-session untouched in writeFailed while writing empty sub-session.
    const brain = { name: 'deck_bulk_brain', projectName: 'proj', projectDir: home, role: 'brain', state: 'running', agentType: 'claude-code-sdk', contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProject } };
    const busySub = { ...brain, name: 'deck_bulk_w1', role: 'w1', parentSession: 'deck_bulk_brain', userCreated: true };
    const emptySub = { ...brain, name: 'deck_bulk_w2', role: 'w2', parentSession: 'deck_bulk_brain', userCreated: true };
    const handlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_bulk_brain', namespace: brain.contextNamespace },
      {
        sendDeps: { listSessions: () => [brain, busySub, emptySub] as never },
        identityOptions: { endpoint: { serverId: 'srv-1', workerUrl: 'http://localhost', token: 'tok' } },
        applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
      },
    );
    const seedRes = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session', target: 'deck_bulk_w1', content: 'Keep this sub-session rule intact.',
    }) as { status: string; profile: { scopeKey: string } };
    expect(seedRes.status).toBe('ok');
    const bulkRes = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'session', content: 'New brain rule.', all: true,
    }) as { status: string; written: string[]; writeFailed?: string[] };
    expect(bulkRes.status).toBe('ok');
    expect(bulkRes.written).toContain('deck_bulk_w2');
    expect(bulkRes.writeFailed).toContain('deck_bulk_w1');
    expect((await getLocalSessionIdentityProfile('session', seedRes.profile.scopeKey))?.content).toBe('Keep this sub-session rule intact.');
  });

  it('closes round 2 P0s: late clear ACK vs same-content recreate, user ACK history summary, localOverride reflection, and empty-precheck race', async () => {
    const { applyUserCloudSync } = await import('../../src/daemon/session-identity-local-store.js');
    const { handleSessionIdentityPush } = await import('../../src/daemon/session-identity-server-sync.js');

    // P0-1: rev 10 clear initiated; peer recreates SAME content at rev 12 before clear ACK rev 11 arrives.
    const sameContent = 'Shared rule recreated with identical text.';
    await applyUserCloudSync({ deleted: false, revision: 10, updatedAt: 10_000, content: sameContent, contentHash: sha256(sameContent) });
    setSessionIdentityReportSender(async (report) => {
      // Simulate peer recreating identical content at rev 12 before rev 11 clear ACK returns.
      await applyUserCloudSync({ deleted: false, revision: 12, updatedAt: 12_000, content: sameContent, contentHash: sha256(sameContent) });
      return {
        type: SESSION_IDENTITY_WS.REPORT_ACK,
        requestId: String(report.requestId ?? ''),
        ok: true,
        status: 'saved',
        profile: null,
        deleted: true,
        revision: 11,
        updatedAt: 11_000,
      };
    });
    const clearedLate = await removeLocalSessionIdentityProfile('user', '', {
      source: 'mcp',
      expectedContentHash: sha256(sameContent),
      clearReason: 'Clearing stale global rule before peer recreated same text',
      previousContentReview: 'Contained shared rule recreated with identical text',
    });
    expect(clearedLate).toBe(false);
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({ content: sameContent, revision: 12 });

    // P0-4: Confirmed user update persists formatted reflection summary into local SQLite history for replaced rev 12.
    const updatedContent = `${sameContent}\nNew safety constraint for production rollouts.`;
    setSessionIdentityReportSender(async (report) => ({
      type: SESSION_IDENTITY_WS.REPORT_ACK,
      requestId: String(report.requestId ?? ''),
      ok: true,
      status: 'saved',
      revision: 13,
      updatedAt: 13_000,
      deleted: false,
      profile: {
        scope: 'user',
        scopeKey: '',
        content: updatedContent,
        contentHash: sha256(updatedContent),
        revision: 13,
        updatedAt: 13_000,
        source: 'mcp',
      },
    }));
    await putLocalSessionIdentityProfile({
      scope: 'user',
      scopeKey: '',
      content: updatedContent,
      expectedContentHash: sha256(sameContent),
      mode: 'compress',
      source: 'mcp',
      requireReflection: true,
      changeReason: 'Adding production rollout safety check to existing user policy',
      keptSummary: 'Kept shared rule recreated with identical text verbatim',
      removedSummary: 'none',
    });
    const userHist = await listLocalSessionIdentityHistory('user', '');
    expect(userHist[0]?.revision).toBe(12);
    expect(userHist[0]?.changeSummary).toContain('Reason: Adding production rollout safety check');

    // P0-2: Legacy no-revision user delete clears watermark so same-connection rev 1 recreate succeeds.
    await handleSessionIdentityPush({ type: SESSION_IDENTITY_WS.PUSH, scope: 'user', deleted: true });
    expect(await getLocalSessionIdentityProfile('user', '')).toBeNull();
    await handleSessionIdentityPush({
      type: SESSION_IDENTITY_WS.PUSH,
      scope: 'user',
      content: 'Legacy recreated rev 1',
      contentHash: sha256('Legacy recreated rev 1'),
      revision: 1,
      updatedAt: 20_000,
    });
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({ content: 'Legacy recreated rev 1', revision: 1 });

    // P0-3a: Empty-precheck race: slot populated by another writer rejects unhashed full overwrite inside BEGIN IMMEDIATE.
    const raceKey = 'srv-1:deck_race_brain';
    await putLocalSessionIdentityProfile({ scope: 'session', scopeKey: raceKey, content: 'Created by peer process.', source: 'web' });
    await expect(putLocalSessionIdentityProfile({
      scope: 'session',
      scopeKey: raceKey,
      content: 'Created by peer process.\nUnchecked addition.',
      source: 'mcp',
      requireBaseHashIfNonEmpty: true,
      requireReflection: true,
    })).rejects.toMatchObject({ code: SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED });

    // P0-3b: Non-empty project localOverride non-lossless overwrite requires reflection (only clear stays exempt).
    const brain = { name: 'deck_lo_brain', projectName: 'proj', projectDir: home, role: 'brain', state: 'running', agentType: 'claude-code-sdk', contextNamespace: { scope: 'user_private', userId: 'user-1', projectId: canonicalProject } };
    const handlers = createMemoryMcpToolHandlers(
      { sessionName: 'deck_lo_brain', namespace: brain.contextNamespace },
      {
        sendDeps: { listSessions: () => [brain] as never },
        identityOptions: { endpoint: { serverId: 'srv-1', workerUrl: 'http://localhost', token: 'tok' } },
        applyEffectiveIdentity: async () => ({ applied: true, runtimeType: 'transport' }),
      },
    );
    const seedLo = await handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'project', localOverride: true, content: 'Local host rule for staging port.',
    }) as { status: string; profile: { contentHash: string } };
    expect(seedLo.status).toBe('ok');
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]({
      identityScope: 'project', localOverride: true, expectedContentHash: seedLo.profile.contentHash,
      content: 'Local host rule for staging port when debug mode is enabled.',
    })).resolves.toMatchObject({ status: 'error', code: SESSION_IDENTITY_GUARD_ERROR.REFLECTION_REQUIRED });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]({
      identityScope: 'project', localOverride: true,
    })).resolves.toMatchObject({ status: 'ok', deleted: true, localOverride: true });
  });

  it('closes round 3 P0s: offline delete reconnect convergence with tombstone baseRevision, and unversioned conflict ACK preserves newer PUSH', async () => {
    const { applyUserCloudSync } = await import('../../src/daemon/session-identity-local-store.js');
    const { handleSessionIdentityPush } = await import('../../src/daemon/session-identity-server-sync.js');

    // P0-1: Daemon holds rev 10, reconnects after server deleted at rev 11 -> tombstone PUSH removes rev 10
    // and first addRules report carries baseRevision=11.
    await applyUserCloudSync({ deleted: false, revision: 10, updatedAt: 10_000, content: 'Old user rule rev 10', contentHash: sha256('Old user rule rev 10') });
    await handleSessionIdentityPush({ type: SESSION_IDENTITY_WS.PUSH, scope: 'user', deleted: true, revision: 11, updatedAt: 11_000 });
    expect(await getLocalSessionIdentityProfile('user', '')).toBeNull();

    const capturedReports: Array<Record<string, unknown>> = [];
    setSessionIdentityReportSender(async (report) => {
      capturedReports.push(report);
      return {
        type: SESSION_IDENTITY_WS.REPORT_ACK,
        requestId: String(report.requestId ?? ''),
        ok: true,
        status: 'saved',
        revision: 12,
        updatedAt: 12_000,
        deleted: false,
        profile: {
          scope: 'user', scopeKey: '', content: 'Recreated after tombstone.',
          contentHash: sha256('Recreated after tombstone.'), revision: 12, updatedAt: 12_000, source: 'mcp',
        },
      };
    });
    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: '', addRules: ['Recreated after tombstone.'], source: 'mcp' });
    expect(capturedReports[0]).toMatchObject({ type: SESSION_IDENTITY_WS.USER_REPORT, baseRevision: 11 });
    expect((await getLocalSessionIdentityProfile('user', ''))?.revision).toBe(12);

    // P0-2a: Unversioned conflict ACK (profile: null, NO revision) arriving after rev 12 PUSH MUST NOT delete rev 12.
    setSessionIdentityReportSender(async (report) => ({
      type: SESSION_IDENTITY_WS.REPORT_ACK,
      requestId: String(report.requestId ?? ''),
      ok: false,
      status: 'conflict',
      profile: null,
      code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
      error: 'Superseded by legacy unversioned conflict',
    }));
    await expect(putLocalSessionIdentityProfile({
      scope: 'user', scopeKey: '', content: 'Recreated after tombstone.\nStale attempt.', source: 'mcp',
      expectedContentHash: sha256('Recreated after tombstone.'),
    })).rejects.toMatchObject({ code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT });
    expect(await getLocalSessionIdentityProfile('user', '')).toMatchObject({ content: 'Recreated after tombstone.', revision: 12 });

    // P0-2b: Versioned tombstone conflict ACK (deleted: true, revision: 13) DOES heal stale rev 12 locally.
    setSessionIdentityReportSender(async (report) => ({
      type: SESSION_IDENTITY_WS.REPORT_ACK,
      requestId: String(report.requestId ?? ''),
      ok: false,
      status: 'conflict',
      profile: null,
      deleted: true,
      revision: 13,
      updatedAt: 13_000,
      code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT,
      error: 'Superseded by tombstone rev 13',
    }));
    await expect(putLocalSessionIdentityProfile({
      scope: 'user', scopeKey: '', content: 'Recreated after tombstone.\nAnother stale attempt.', source: 'mcp',
      expectedContentHash: sha256('Recreated after tombstone.'),
    })).rejects.toMatchObject({ code: SESSION_IDENTITY_GUARD_ERROR.REVISION_CONFLICT });
    expect(await getLocalSessionIdentityProfile('user', '')).toBeNull();
  });
});
