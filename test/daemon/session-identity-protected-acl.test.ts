import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getLocalSessionIdentityProfile,
  localSessionIdentityDbPath,
  localSessionIdentityStorePath,
  putLocalSessionIdentityProfile,
  putLocalSessionIdentityProfileExact,
  resetIdentityStoreCacheForTests,
  stripProtectedCloudDocsFromUserIdentity,
} from '../../src/daemon/session-identity-local-store.js';
import {
  captureIdentityAuthorizationSnapshot,
  clearIdentityLaunchBinding,
  enforceCurrentAuthorizationOnPrompt,
  extractProtectedCloudDocEntries,
  filterIdentityPromptForSessionAsync,
  filterProtectedOverlayByAuthorizedDocs,
  getLiveProtectedUserIdentityOverlay,
  persistExplicitSessionIdentity,
  materializeSessionIdentityPrompt,
  recordAppliedSessionIdentityProof,
  registerIdentityLaunchBinding,
  resetSessionIdentityResolverCacheForTests,
  resolveEffectiveIdentities,
  resolveEffectiveIdentitiesWithSnapshot,
  resolveEffectiveIdentityPrompt,
  resolveEffectiveIdentityPromptWithSnapshot,
  setLiveProtectedUserIdentityOverlay,
} from '../../src/daemon/session-identity-resolver.js';
import { handleSessionIdentityPush } from '../../src/daemon/session-identity-server-sync.js';
import { syncSessionIdentities, syncSessionIdentity } from '../../src/daemon/session-identity-sync.js';
import {
  __resetSharedMemoryAclStateForTests,
  getKnownServerAclEpochWatermark,
  getSharedMemoryAclEpoch,
  invalidateSharedMemoryAcl,
  invalidateSharedMemoryAclForReconnect,
} from '../../src/daemon/shared-context-acl-state.js';
import {
  __clearCloudSkillDocsIndexCacheForTests,
  fetchCloudSkillDocsIndex,
} from '../../src/daemon/cloud-docs-mcp-client.js';
import { identityPromptHash } from '../../src/util/identity-prompt-hash.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import { getSession, upsertSession } from '../../src/store/session-store.js';
import { dispatchSharedContextSend, rematerializeOutboundPayload } from '../../src/agent/transport-runtime-assembly.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

function makeSessionRecord(name: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name,
    projectName: 'proj',
    projectDir: '/tmp/proj',
    role: 'brain',
    agentType: 'codex-sdk',
    state: 'idle',
    sessionInstanceId: `inst-${name}`,
    runtimeEpoch: `epoch-${name}`,
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('Unit B: protected CloudDocs identity isolation, live auth & pre-apply re-check', () => {
  const dirs: string[] = [];
  let prevCredEnv: string | undefined;

  function makeHome(prefix = 'imcodes-unitb-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  function seedStoreSession(name: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
    const rec = makeSessionRecord(name, overrides);
    upsertSession(rec);
    return getSession(name) ?? rec;
  }

  function mockBatchAuthFetch(
    config: () => {
      allowedDocIds: string[];
      authorizedSessionNames?: string[];
      targets?: Array<{
        serverId?: string;
        sessionName: string;
        sessionInstanceId?: string;
        runtimeEpoch?: string;
        actorKind?: 'owner' | 'participant';
        actorUserId?: string | null;
        aclEpoch?: number;
        authorized: boolean;
        allowedDocIds?: string[];
      }>;
      aclEpoch?: number;
      omitOuterAclEpoch?: boolean;
      throwError?: boolean;
    },
    spyOut?: { calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> },
  ) {
    const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const rawBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      const rawHeaders: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers as Record<string, unknown>)) {
          if (typeof v === 'string') rawHeaders[k.toLowerCase()] = v;
        }
      }
      spyOut?.calls.push({ url, headers: rawHeaders, body: rawBody });
      const state = config();
      if (state.throwError) throw new Error('ECONNREFUSED');
      if (url.includes('/skill-index')) {
        return new Response(JSON.stringify({
          docs: state.allowedDocIds.map((id) => ({ id, title: `Doc ${id}`, folderId: null, updatedAt: 1 })),
          foldedFolders: [],
          totalMatched: state.allowedDocIds.length,
          truncated: false,
        }), { status: 200 });
      }
      const reqTargetObjs = Array.isArray(rawBody?.targets)
        ? (rawBody.targets as Array<{
            sessionName: string;
            sessionInstanceId?: string;
            runtimeEpoch?: string;
            actorKind?: 'owner' | 'participant';
            actorUserId?: string | null;
          }>)
        : [];
      const reqTargets = reqTargetObjs.map((t) => t.sessionName);
      const authorizedSessionNames = state.authorizedSessionNames ?? reqTargets;
      const effectiveAclEpoch = state.aclEpoch ?? Math.max(
        getSharedMemoryAclEpoch(),
        getLiveProtectedUserIdentityOverlay()?.aclEpoch ?? 0,
      );
      const targets = state.targets ?? reqTargetObjs.map((t) => ({
        serverId: 'srv-1',
        sessionName: t.sessionName,
        ...(t.sessionInstanceId !== undefined ? { sessionInstanceId: t.sessionInstanceId } : {}),
        ...(t.runtimeEpoch !== undefined ? { runtimeEpoch: t.runtimeEpoch } : {}),
        ...(t.actorKind !== undefined ? { actorKind: t.actorKind } : {}),
        actorUserId: t.actorUserId ?? 'owner-1',
        aclEpoch: effectiveAclEpoch,
        authorized: authorizedSessionNames.includes(t.sessionName),
        allowedDocIds: state.allowedDocIds,
      }));
      return new Response(JSON.stringify({
        allowedDocIds: state.allowedDocIds,
        authorizedSessionNames,
        targets,
        ...(state.omitOuterAclEpoch ? {} : { aclEpoch: effectiveAclEpoch }),
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fn as unknown as typeof fetch);
    return fn;
  }

  beforeEach(() => {
    prevCredEnv = process.env.IMCODES_CREDENTIALS_PATH;
    __resetSharedMemoryAclStateForTests();
    __clearCloudSkillDocsIndexCacheForTests();
    resetSessionIdentityResolverCacheForTests();
    resetIdentityStoreCacheForTests();
  });

  afterEach(() => {
    vi.doUnmock('../../src/agent/tmux.js');
    vi.doUnmock('../../src/agent/session-manager.js');
    vi.doUnmock('../../src/store/session-store.js');
    vi.doUnmock('../../src/daemon/session-resource-service.js');
    vi.doUnmock('../../src/daemon/terminal-streamer.js');
    vi.doUnmock('../../src/agent/agent-version.js');
    vi.doUnmock('../../src/agent/structured-session-bootstrap.js');
    vi.doUnmock('../../src/daemon/jsonl-watcher.js');
    vi.doUnmock('../../src/daemon/native-collaboration-guard.js');
    vi.doUnmock('../../src/agent/native-agent-fence.js');
    vi.doUnmock('../../src/daemon/restart-continuation.js');
    vi.doUnmock('../../src/daemon/timeline-emitter.js');
    vi.doUnmock('../../src/daemon/session-error.js');
    vi.doUnmock('../../src/daemon/subsession-sync.js');
    vi.doUnmock('../../src/agent/provider-registry.js');
    vi.doUnmock('../../src/agent/transport-session-runtime.js');
    vi.doUnmock('../../src/daemon/transport-relay.js');
    vi.doUnmock('../../src/daemon/codex-runtime-config.js');
    vi.doUnmock('../../src/agent/session-auth-context.js');
    vi.doUnmock('../../src/agent/runtime-context-bootstrap.js');
    vi.doUnmock('../../src/context/materialization-coordinator.js');
    vi.doUnmock('../../src/daemon/process-send-lock.js');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (prevCredEnv === undefined) delete process.env.IMCODES_CREDENTIALS_PATH;
    else process.env.IMCODES_CREDENTIALS_PATH = prevCredEnv;
    __resetSharedMemoryAclStateForTests();
    __clearCloudSkillDocsIndexCacheForTests();
    resetSessionIdentityResolverCacheForTests();
    resetIdentityStoreCacheForTests();
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('P0 1: strips protected CloudDocs across USER, PROJECT, PAIR, and SESSION persist/read/sync boundaries including persistExplicitSessionIdentity & offline restart', async () => {
    const home = makeHome();
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();

    const mixedOrgAndPersonal = [
      '<!-- imcodes-org-identity:start -->',
      '<enterprise_identity name="Acme">',
      'Always follow Acme security rules.',
      '',
      '## Protected Cloud Docs',
      '- [CloudDoc: Secret Comp | id=cdoc_1]',
      '  Confidential salary bands',
      '- [CloudDoc: Public Handbook | id=cdoc_2] Safe handbook summary',
      '</enterprise_identity>',
      '<!-- imcodes-org-identity:end -->',
      '',
      '<imcodes-cloud-doc-context docId="cdoc_3">',
      'Secret architecture spec',
      '</imcodes-cloud-doc-context>',
      '',
      'Personal rule: prefer vitest.',
    ].join('\n');

    const { stripped } = stripProtectedCloudDocsFromUserIdentity(mixedOrgAndPersonal);
    expect(stripped).toContain('Always follow Acme security rules.');
    expect(stripped).toContain('Personal rule: prefer vitest.');
    expect(stripped).not.toContain('Secret Comp');
    expect(stripped).not.toContain('Confidential salary bands');

    // persistExplicitSessionIdentity (session.start) strips protected CloudDocs before saving SESSION scope
    await persistExplicitSessionIdentity(
      'deck_proj_brain',
      'Explicit session instruction.\n[CloudDoc: Salary | id=cdoc_secret] $500k cap',
      { boundServerId: async () => 'srv-1' },
    );
    await putLocalSessionIdentityProfile({
      scope: 'project',
      scopeKey: 'proj',
      content: 'Project baseline\n<imcodes-cloud-doc-context docId="cdoc_p">Secret Project Doc</imcodes-cloud-doc-context>',
      source: 'mcp',
    });

    const savedSession = await getLocalSessionIdentityProfile('session', 'srv-1:deck_proj_brain');
    expect(savedSession?.content).toBe('Explicit session instruction.');
    expect(savedSession?.content).not.toContain('cdoc_secret');
    expect(savedSession?.content).not.toContain('$500k');

    // Only-protected explicit SESSION input removes any prior SESSION profile rather than storing protected text
    await persistExplicitSessionIdentity(
      'deck_proj_only_secret',
      '[CloudDoc: Only Secret | id=cdoc_only] Secret Only Body',
      { boundServerId: async () => 'srv-1' },
    );
    expect(await getLocalSessionIdentityProfile('session', 'srv-1:deck_proj_only_secret')).toBeNull();

    // Legacy v1 DB rows in SESSION/USER scope are sanitized on DB reopen (v2 migration)
    resetIdentityStoreCacheForTests();
    const db = new DatabaseSync(localSessionIdentityDbPath());
    db.prepare(`DELETE FROM session_identity_meta WHERE key = 'protected_clouddocs_sanitized_v2'`).run();
    db.prepare(`INSERT OR REPLACE INTO session_identity_profiles (scope, scope_key, content, content_hash, revision, updated_at, source, source_file) VALUES (?, ?, ?, ?, 1, 100, 'web', NULL)`)
      .run('session', 'srv-1:deck_proj_legacy', 'Session Keep\n[CloudDoc: Legacy | id=cdoc_leg] Legacy Secret', 'raw-hash');
    db.close();

    const reopened = await getLocalSessionIdentityProfile('session', 'srv-1:deck_proj_legacy');
    expect(reopened?.content).toBe('Session Keep');
    expect(reopened?.content).not.toContain('Legacy Secret');

    // Defense-in-depth at resolver read boundary: even direct listProfiles/getProfilesByKeys returning raw SESSION/PROJECT protected text are stripped from plainPrompt
    seedStoreSession('deck_proj_brain');
    const resolvedMockedReader = await resolveEffectiveIdentityPromptWithSnapshot(
      { name: 'deck_proj_brain', projectName: 'proj', sessionInstanceId: 'inst-deck_proj_brain', runtimeEpoch: 'epoch-deck_proj_brain' },
      {
        boundServerId: async () => 'srv-1',
        listProfiles: async () => [
          {
            scope: 'session',
            scopeKey: 'srv-1:deck_proj_brain',
            content: 'Keep Session Rule\n[CloudDoc: Smuggled | id=cdoc_smuggled] Smuggled Body',
            contentHash: 'h1',
            revision: 1,
            updatedAt: 1,
            source: 'web',
          },
          {
            scope: 'project',
            scopeKey: 'proj',
            content: 'Keep Project Rule',
            contentHash: 'h2',
            revision: 1,
            updatedAt: 1,
            source: 'mcp',
          },
        ],
      },
    );
    expect(resolvedMockedReader.plainPrompt).toContain('Keep Session Rule');
    expect(resolvedMockedReader.plainPrompt).toContain('Keep Project Rule');
    expect(resolvedMockedReader.plainPrompt).not.toContain('Smuggled Body');
    expect(resolvedMockedReader.prompt).not.toContain('Smuggled Body');

    // First-start explicit -> simulated offline restart & sync -> preserves non-protected SESSION+PROJECT, zero protected content
    resetIdentityStoreCacheForTests();
    resetSessionIdentityResolverCacheForTests();
    seedStoreSession('deck_proj_brain');
    const offlineAfterRestart = await resolveEffectiveIdentityPromptWithSnapshot(
      { name: 'deck_proj_brain', projectName: 'proj', sessionInstanceId: 'inst-deck_proj_brain', runtimeEpoch: 'epoch-deck_proj_brain' },
      { boundServerId: async () => 'srv-1' },
    );
    expect(offlineAfterRestart.plainPrompt).toContain('Explicit session instruction.');
    expect(offlineAfterRestart.plainPrompt).toContain('Project baseline');
    expect(offlineAfterRestart.prompt).toBe(offlineAfterRestart.plainPrompt);
    expect(offlineAfterRestart.prompt).not.toContain('$500k');
    expect(offlineAfterRestart.prompt).not.toContain('Secret Project Doc');

    // Legacy JSON migration also strips protected CloudDocs across non-USER scopes too
    const legacyHome = makeHome('imcodes-unitb-legacy-');
    vi.stubEnv('IMCODES_HOME', legacyHome);
    resetIdentityStoreCacheForTests();
    writeFileSync(localSessionIdentityStorePath(), JSON.stringify({
      version: 1,
      profiles: {
        'session:srv-1:s1': {
          scope: 'session',
          scopeKey: 'srv-1:s1',
          content: 'JSON Session Keep\n[CloudDoc: JSON Secret | id=cdoc_json] Hidden',
          contentHash: 'json-h',
          revision: 1,
          updatedAt: 1,
          source: 'web',
        },
      },
    }));
    const migrated = await getLocalSessionIdentityProfile('session', 'srv-1:s1');
    expect(migrated?.content).toBe('JSON Session Keep');
  });

  it('P0 2: requires per-doc ID binding (omits untagged prose) and falls back directly to plainPrompt on revocation without re-parsing strings', () => {
    const rawOverlay = [
      '## Protected Cloud Docs',
      'Untagged prose inside section MUST NOT leak even when another doc is authorized:',
      '- [CloudDoc: Allowed | id=cdoc_ok]',
      '  Allowed summary line',
      '- [CloudDoc: Revoked | id=cdoc_revoked]',
      '  Revoked secret summary line',
      '## Arbitrary Secret Heading',
      'Untagged paragraph outside protected heading MUST be omitted',
      '<imcodes-cloud-doc-context>Untagged XML without docId MUST be omitted</imcodes-cloud-doc-context>',
      '<imcodes-cloud-doc-context docId="cdoc_xml_ok">Allowed XML</imcodes-cloud-doc-context>',
    ].join('\n');

    const parsedEntries = extractProtectedCloudDocEntries(rawOverlay);
    expect(parsedEntries.map((e) => e.docId)).toEqual(['cdoc_ok', 'cdoc_revoked', 'cdoc_xml_ok']);

    const filtered = filterProtectedOverlayByAuthorizedDocs(rawOverlay, new Set(['cdoc_ok', 'cdoc_xml_ok']));
    expect(filtered).toContain('Allowed');
    expect(filtered).toContain('Allowed summary line');
    expect(filtered).toContain('Allowed XML');
    expect(filtered).not.toContain('Untagged prose');
    expect(filtered).not.toContain('Untagged paragraph');
    expect(filtered).not.toContain('Untagged XML');
    expect(filtered).not.toContain('Revoked');

    // Structured overlay with NO identifiable docIds at all never activates
    setLiveProtectedUserIdentityOverlay({
      content: 'Freeform unattributed protected text with no CloudDoc ID',
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: new Set(['sess-1']),
    });
    expect(filterProtectedOverlayByAuthorizedDocs('Freeform text with no ID', new Set(['cdoc_ok']))).toBe('');

    // Revocation fallback returns plainPrompt directly without string-guessing
    const snap = captureIdentityAuthorizationSnapshot();
    invalidateSharedMemoryAcl();
    const resolvedFallback = enforceCurrentAuthorizationOnPrompt(
      {
        prompt: '<imcodes-agent-identity>\n<user>\nStatic\nWeird Custom Format That Would Confuse Regex\n</user>\n</imcodes-agent-identity>',
        plainPrompt: '<imcodes-agent-identity>\n<user>\nStatic\n</user>\n</imcodes-agent-identity>',
      },
      snap,
    );
    expect(resolvedFallback).toBe('<imcodes-agent-identity>\n<user>\nStatic\n</user>\n</imcodes-agent-identity>');
  });

  it('P0 3: online auth checks target session eligibility independently of doc readability, reads transport authority, and fails closed when target/instance cannot be confirmed', async () => {
    const home = makeHome();
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    let targetEligible = true;
    const fetchSpy = { calls: [] as Array<{ url: string; headers: Record<string, string>; body: unknown }> };
    mockBatchAuthFetch(
      () => ({
        allowedDocIds: ['cdoc_1'], // Doc remains readable!
        authorizedSessionNames: targetEligible ? ['sess-1'] : [],
      }),
      fetchSpy,
    );

    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Static Base\n[CloudDoc: Doc 1 | id=cdoc_1] Target Secret',
      contentHash: 'h-target',
      revision: 1,
      updatedAt: Date.now(),
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: ['sess-1'],
    });

    // Unconfirmed target / missing runtime instance (not in session-store and no sessionInstanceId/runtimeEpoch) -> plain only!
    const unconfirmed = await resolveEffectiveIdentities([{ name: 'sess-unregistered' }], {
      boundServerId: async () => 'srv-1',
    });
    expect(unconfirmed.get('sess-unregistered')?.prompt).toContain('Static Base');
    expect(unconfirmed.get('sess-unregistered')?.prompt).not.toContain('Target Secret');

    // Registered live session with authorized target -> injected
    seedStoreSession('sess-1', { runtimeType: 'process' });
    const allowed = await resolveEffectiveIdentities([{ name: 'sess-1' }], {
      boundServerId: async () => 'srv-1',
    });
    expect(allowed.get('sess-1')?.prompt).toContain('Target Secret');
    expect(fetchSpy.calls.at(-1)?.url).toContain('/api/cloud-docs/identity-authorizations');

    // Doc STILL readable (allowedDocIds: ['cdoc_1']), but target session lost eligibility on server (old PUSH unchanged) -> drops protected content!
    targetEligible = false;
    const targetRevoked = await resolveEffectiveIdentities([{ name: 'sess-1' }], {
      boundServerId: async () => 'srv-1',
    });
    expect(targetRevoked.get('sess-1')?.prompt).toContain('Static Base');
    expect(targetRevoked.get('sess-1')?.prompt).not.toContain('Target Secret');

    // Transport session with restricted/ambiguous participant runtime authority fails closed (plain only), while explicit valid transport participant sends authority header
    targetEligible = true;
    const txRestrictedRec = seedStoreSession('tx-restricted', { runtimeType: 'transport' });
    const restrictedRuntime = {
      getTurnOriginSummary: () => ({ state: 'mixed' as const, actorUserId: 'user-p1', authority: null }),
    };
    const restrictedOut = await resolveEffectiveIdentities(
      [{ name: 'tx-restricted', sessionInstanceId: txRestrictedRec.sessionInstanceId, runtimeEpoch: txRestrictedRec.runtimeEpoch, runtime: restrictedRuntime }],
      { boundServerId: async () => 'srv-1' },
    );
    expect(restrictedOut.get('tx-restricted')?.prompt).not.toContain('Target Secret');

    // Valid transport participant passes shared-machine authority header on batch auth request
    const txPartRec = seedStoreSession('tx-participant', { runtimeType: 'transport' });
    setLiveProtectedUserIdentityOverlay({
      content: '[CloudDoc: Doc 1 | id=cdoc_1] Participant Secret',
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: new Set(['tx-participant']),
    });
    const partRuntime = {
      getTurnOriginSummary: () => ({ state: 'participant' as const, actorUserId: 'user-p2', authority: 'sma-token-p2' }),
    };
    fetchSpy.calls.length = 0;
    mockBatchAuthFetch(() => ({
      allowedDocIds: ['cdoc_1'],
      authorizedSessionNames: ['tx-participant'],
    }), fetchSpy);
    const mismatchedOut = await resolveEffectiveIdentities(
      [{ name: 'tx-participant', sessionInstanceId: 'stale-instance-id', runtimeEpoch: txPartRec.runtimeEpoch, runtime: partRuntime }],
      { boundServerId: async () => 'srv-1' },
    );
    expect(mismatchedOut.get('tx-participant')?.prompt).not.toContain('Participant Secret');
    expect(fetchSpy.calls).toHaveLength(0);

    const partOut = await resolveEffectiveIdentities(
      [{ name: 'tx-participant', sessionInstanceId: txPartRec.sessionInstanceId, runtimeEpoch: txPartRec.runtimeEpoch, runtime: partRuntime }],
      { boundServerId: async () => 'srv-1' },
    );
    expect(fetchSpy.calls).toHaveLength(1);
    expect(partOut.get('tx-participant')?.prompt).toContain('Participant Secret');
    expect(fetchSpy.calls[0]?.headers['x-imcodes-shared-machine-authority']).toBe('sma-token-p2');

    // Stopped session fails closed even if PUSH lists it
    seedStoreSession('sess-stopped', { state: 'stopped' });
    const stoppedOut = await resolveEffectiveIdentities([{ name: 'sess-stopped' }], {
      boundServerId: async () => 'srv-1',
    });
    expect(stoppedOut.get('sess-stopped')?.prompt).not.toContain('Target Secret');
  });

  it('P0 5: separates server global epoch from local scoped invalidation (recovery works, delayed old push rejected, independent scope preserved)', async () => {
    const home = makeHome();
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));
    mockBatchAuthFetch(() => ({ allowedDocIds: ['cdoc_1'] }));

    seedStoreSession('sess-ent1', { contextNamespace: { scope: 'org_shared', enterpriseId: 'ent-1', projectId: 'p1' } });
    seedStoreSession('sess-ent2', { contextNamespace: { scope: 'org_shared', enterpriseId: 'ent-2', projectId: 'p2' } });
    const ent1Ref = { name: 'sess-ent1', contextNamespace: { enterpriseId: 'ent-1', projectId: 'p1' } };
    const ent2Ref = { name: 'sess-ent2', contextNamespace: { enterpriseId: 'ent-2', projectId: 'p2' } };

    // Push v3 at global aclEpoch=0 -> both ent-1 and ent-2 authorized
    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Static Base\n[CloudDoc: Doc 1 | id=cdoc_1] Scoped Secret',
      contentHash: 'h-v3',
      revision: 3,
      updatedAt: 300,
      aclEpoch: 0,
      authorizedSessionNames: ['sess-ent1', 'sess-ent2'],
    });
    const before = await resolveEffectiveIdentities([ent1Ref, ent2Ref], { boundServerId: async () => 'srv-1' });
    expect(before.get('sess-ent1')?.prompt).toContain('Scoped Secret');
    expect(before.get('sess-ent2')?.prompt).toContain('Scoped Secret');

    // Scoped invalidation ONLY on ent-1 (global currentAclEpoch stays 0!)
    invalidateSharedMemoryAcl(undefined, { actorUserId: 'user-a', scope: 'project_shared', enterpriseId: 'ent-1' });
    expect(getSharedMemoryAclEpoch()).toBe(0);

    // Independent ent-2 MUST preserve its permissions; ent-1 MUST drop protected content!
    const duringScoped = await resolveEffectiveIdentities([ent1Ref, ent2Ref], { boundServerId: async () => 'srv-1' });
    expect(duringScoped.get('sess-ent1')?.prompt).not.toContain('Scoped Secret');
    expect(duringScoped.get('sess-ent2')?.prompt).toContain('Scoped Secret');

    // Delayed pre-invalidation push (rev=3, updatedAt=300, aclEpoch=0 OR missing aclEpoch) MUST stay rejected
    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Static Base\n[CloudDoc: Doc 1 | id=cdoc_1] Stale Replay Body',
      contentHash: 'h-v3-stale',
      revision: 3,
      updatedAt: 300,
      aclEpoch: 0,
      authorizedSessionNames: ['sess-ent1', 'sess-ent2'],
    });
    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Static Base\n[CloudDoc: Doc 1 | id=cdoc_1] Stale NoEpoch Body',
      contentHash: 'h-no-epoch',
      revision: 4,
      updatedAt: 400,
      authorizedSessionNames: ['sess-ent1', 'sess-ent2'],
    });
    const afterStale = await resolveEffectiveIdentities([ent1Ref, ent2Ref], { boundServerId: async () => 'srv-1' });
    expect(afterStale.get('sess-ent1')?.prompt).not.toContain('Stale Replay Body');
    expect(afterStale.get('sess-ent1')?.prompt).not.toContain('Stale NoEpoch Body');
    expect(afterStale.get('sess-ent2')?.prompt).toContain('Scoped Secret');

    // Fresh recovery push AFTER scoped invalidation (rev=4, updatedAt=401, global aclEpoch STILL 0!) recovers cleanly!
    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Static Base\n[CloudDoc: Doc 1 | id=cdoc_1] Recovered Secret',
      contentHash: 'h-v4',
      revision: 4,
      updatedAt: 401,
      aclEpoch: 0,
      authorizedSessionNames: ['sess-ent1', 'sess-ent2'],
    });
    const recovered = await resolveEffectiveIdentities([ent1Ref, ent2Ref], { boundServerId: async () => 'srv-1' });
    expect(recovered.get('sess-ent1')?.prompt).toContain('Recovered Secret');
    expect(recovered.get('sess-ent2')?.prompt).toContain('Recovered Secret');
  });

  it('P0 4 (Process): holds send lock and prepares private writer BEFORE final check so revocation during prepare drops protected content with zero temp files', async () => {
    vi.resetModules();
    const home = makeHome('imcodes-unitb-proc-lock-');
    vi.stubEnv('IMCODES_HOME', home);
    const writtenTempFiles: string[] = [];
    const deliveredTexts: Array<{ session: string; text: string }> = [];

    const store = new Map<string, SessionRecord>();
    store.set('deck_proj_brain', makeSessionRecord('deck_proj_brain', { runtimeType: 'process' }));

    vi.doMock('../../src/store/session-store.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../src/store/session-store.js')>();
      return {
        ...actual,
        getSession: vi.fn((name: string) => store.get(name) ?? null),
        upsertSession: vi.fn((rec: SessionRecord) => { store.set(rec.name, rec); }),
        listSessions: vi.fn(() => [...store.values()]),
      };
    });
    vi.doMock('../../src/agent/tmux.js', () => ({
      sendKeys: vi.fn(async (s: string, t: string) => {
        writtenTempFiles.push(t);
        deliveredTexts.push({ session: s, text: t });
      }),
      preparePrivateInputWriter: vi.fn(async (session: string) => {
        // Simulate ACL revocation happening while preparePrivateInputWriter awaits backend setup BEFORE returning sync writer!
        const acl = await import('../../src/daemon/shared-context-acl-state.js');
        acl.invalidateSharedMemoryAcl();
        return (text: string) => {
          deliveredTexts.push({ session, text });
        };
      }),
    }));

    const { deliverProcessInitialContext } = await import('../../src/daemon/process-initial-context.js');
    const { captureIdentityAuthorizationSnapshot: snapInMod } = await import('../../src/daemon/session-identity-resolver.js');
    const { __resetSharedMemoryAclStateForTests: resetAclInMod } = await import('../../src/daemon/shared-context-acl-state.js');
    resetAclInMod();

    const snapshot = snapInMod();
    const result = await deliverProcessInitialContext({
      sessionName: 'deck_proj_brain',
      expectedInstanceId: 'inst-deck_proj_brain',
      expectedRuntimeEpoch: 'epoch-deck_proj_brain',
      description: 'Agent desc',
      resolvedIdentity: {
        prompt: '<imcodes-agent-identity>\n<user>\nPlain Base\n\n[CloudDoc: Doc | id=c1] SECRET BODY\n</user>\n</imcodes-agent-identity>',
        plainPrompt: '<imcodes-agent-identity>\n<user>\nPlain Base\n</user>\n</imcodes-agent-identity>',
        snapshot,
      },
    });

    expect(result.delivered).toBe(true);
    expect(writtenTempFiles).toHaveLength(0);
    expect(deliveredTexts).toHaveLength(1);
    expect(deliveredTexts[0]?.text).toContain('Plain Base');
    expect(deliveredTexts[0]?.text).not.toContain('SECRET BODY');
    expect(store.get('deck_proj_brain')?.appliedIdentityHash).toBe(
      identityPromptHash('<imcodes-agent-identity>\n<user>\nPlain Base\n</user>\n</imcodes-agent-identity>'),
    );

    // Runtime instance mismatch aborts delivery completely
    deliveredTexts.length = 0;
    const staleResult = await deliverProcessInitialContext({
      sessionName: 'deck_proj_brain',
      expectedInstanceId: 'wrong-instance',
      expectedRuntimeEpoch: 'epoch-deck_proj_brain',
      resolvedIdentity: {
        prompt: 'Should Not Send',
        plainPrompt: 'Should Not Send',
        snapshot: null,
      },
    });
    expect(staleResult.delivered).toBe(false);
    expect(deliveredTexts).toHaveLength(0);
  });

  it('P0 4 (Transport): invalidation before first turn OR mid-assembly before provider.send drops protected content and falls back to plainPrompt without waiting for sync', async () => {
    const providerPayloads: Array<unknown> = [];
    const fakeProvider = {
      id: 'codex-sdk',
      connectionMode: 'local-sdk' as const,
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: false,
        multiTurn: true,
        attachments: false,
      },
      send: vi.fn(async (_sid: string, payload: unknown) => {
        providerPayloads.push(payload);
      }),
    };

    // 1. Assembly async gap counterexample: resolveAuthoredContext triggers ACL revocation BEFORE provider.send!
    const snap = captureIdentityAuthorizationSnapshot();
    await dispatchSharedContextSend(
      fakeProvider as never,
      'psid-1',
      {
        userMessage: 'hello',
        identityPrompt: '<imcodes-agent-identity>\n<user>\nPlain Rule\n</user>\n</imcodes-agent-identity>',
        namespace: { scope: 'personal', projectId: 'p1' },
      },
      {
        flags: { runtimeSend: true, shadowDiagnostics: false, retryOnFailure: false },
        resolveAuthoredContext: async () => {
          invalidateSharedMemoryAcl();
          return [];
        },
        resolveIdentityBeforeSend: () => enforceCurrentAuthorizationOnPrompt(
          {
            prompt: '<imcodes-agent-identity>\n<user>\nPlain Rule\n\nProtected Secret\n</user>\n</imcodes-agent-identity>',
            plainPrompt: '<imcodes-agent-identity>\n<user>\nPlain Rule\n</user>\n</imcodes-agent-identity>',
          },
          snap,
        ),
      },
    );
    expect(providerPayloads).toHaveLength(1);
    const sentPayload = providerPayloads[0] as { systemText?: string; sessionSystemText?: string };
    const serialized1 = JSON.stringify(sentPayload);
    expect(serialized1).toContain('Plain Rule');
    expect(serialized1).not.toContain('Protected Secret');

    // 2. Post-launch revocation before first turn on TransportSessionRuntime (no 60s sync run yet!):
    __resetSharedMemoryAclStateForTests();
    resetSessionIdentityResolverCacheForTests();
    const sentAtFirstTurn: unknown[] = [];
    const runtimeProvider = {
      id: 'codex-sdk',
      connectionMode: 'local-sdk' as const,
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: true,
        multiTurn: true,
        attachments: false,
      },
      createSession: vi.fn(async () => 'psid-tx-1'),
      send: vi.fn(async (_sid: string, payload: unknown) => {
        sentAtFirstTurn.push(payload);
      }),
      onDelta: vi.fn(() => () => {}),
      onComplete: vi.fn(() => () => {}),
      onError: vi.fn(() => () => {}),
    };
    const runtime = new TransportSessionRuntime(runtimeProvider as never, 'deck_tx_first_turn');
    const txSnap = captureIdentityAuthorizationSnapshot();
    await runtime.initialize({
      sessionKey: 'deck_tx_first_turn',
      sessionName: 'deck_tx_first_turn',
      projectName: 'p1',
      cwd: '/tmp/proj',
      identityPrompt: '<imcodes-agent-identity>\n<user>\nTx Plain Only\n\nTx Secret Protected\n</user>\n</imcodes-agent-identity>',
      identityPlainPrompt: '<imcodes-agent-identity>\n<user>\nTx Plain Only\n</user>\n</imcodes-agent-identity>',
      identityAuthSnapshot: txSnap,
    });
    // Revoke BEFORE first turn (and without calling applyEffectiveSessionIdentity or 60s sync!)
    invalidateSharedMemoryAcl();
    runtime.send('Run first turn task');
    await vi.waitFor(() => {
      expect(sentAtFirstTurn).toHaveLength(1);
    });
    const firstTurnSerialized = JSON.stringify(sentAtFirstTurn[0]);
    expect(firstTurnSerialized).toContain('Tx Plain Only');
    expect(firstTurnSerialized).not.toContain('Tx Secret Protected');
  });

  it('P0 6: preserves still-authorized ordinary/beyond-30 CloudDocs via batch authorization and drops revoked docs individually', async () => {
    const home = makeHome();
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    // 45 docs (exceeds the 30-item skill-index display cap!)
    let allowedDocs = Array.from({ length: 45 }, (_, i) => `cdoc_${i}`);
    const fetchSpy = { calls: [] as Array<{ url: string; headers: Record<string, string>; body: unknown }> };
    mockBatchAuthFetch(() => ({ allowedDocIds: allowedDocs }), fetchSpy);

    const overlayLines = [
      'Static Org Policy',
      '## Protected Cloud Docs',
      ...Array.from({ length: 45 }, (_, i) => `- [CloudDoc: Ordinary Doc ${i} | id=cdoc_${i}]\n  Summary ${i}`),
    ].join('\n');

    const sessions = Array.from({ length: 20 }, (_, i) => {
      const name = `sess-scale-${i}`;
      return seedStoreSession(name);
    });

    await handleSessionIdentityPush({
      scope: 'user',
      content: overlayLines,
      contentHash: 'h-45',
      revision: 1,
      updatedAt: Date.now(),
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: sessions.map((s) => s.name),
    });

    // Warm display index cache with truncated 30-item skill-index; identity resolver must NOT rely on it!
    await fetchCloudSkillDocsIndex({ serverUrl: 'https://cloud.example.test', serverId: 'srv-1', token: 'srv-tok' });
    fetchSpy.calls.length = 0;

    const initialResolved = await resolveEffectiveIdentities(sessions, { boundServerId: async () => 'srv-1' });
    expect(fetchSpy.calls).toHaveLength(1);
    expect(fetchSpy.calls[0]?.url).toContain('/api/cloud-docs/identity-authorizations');
    expect(initialResolved.get('sess-scale-0')?.prompt).toContain('Ordinary Doc 0');
    expect(initialResolved.get('sess-scale-0')?.prompt).toContain('Ordinary Doc 44');

    // Revoke ONLY cdoc_35 (beyond 30!) -> cdoc_0 and cdoc_44 stay preserved while cdoc_35 drops cleanly!
    allowedDocs = allowedDocs.filter((id) => id !== 'cdoc_35');
    const afterSingleRevoke = await resolveEffectiveIdentities([sessions[0]!], { boundServerId: async () => 'srv-1' });
    const promptAfter = afterSingleRevoke.get('sess-scale-0')?.prompt ?? '';
    expect(promptAfter).toContain('Ordinary Doc 0');
    expect(promptAfter).toContain('Ordinary Doc 44');
    expect(promptAfter).not.toContain('Ordinary Doc 35');
    expect(promptAfter).not.toContain('Summary 35\n');
  });

  it('counterexample (b) & (d): bypasses warmed cache and fails closed offline / on restart while preserving personal & project rules', async () => {
    const home = makeHome();
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    let online = true;
    let docAllowed = true;
    mockBatchAuthFetch(() => ({
      allowedDocIds: docAllowed ? ['cdoc_warm'] : [],
      throwError: !online,
    }));

    seedStoreSession('sess-1');
    await fetchCloudSkillDocsIndex({ serverUrl: 'https://cloud.example.test', serverId: 'srv-1', token: 'srv-tok' });

    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Personal Base\n[CloudDoc: Warm Doc | id=cdoc_warm] Warm Secret',
      contentHash: 'h-warm',
      revision: 1,
      updatedAt: Date.now(),
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: ['sess-1'],
    });
    await putLocalSessionIdentityProfile({ scope: 'project', scopeKey: 'proj', content: 'Project rule', source: 'mcp' });

    docAllowed = false;
    const resolvedRevoked = await resolveEffectiveIdentityPrompt({ name: 'sess-1', projectName: 'proj' }, {
      boundServerId: async () => 'srv-1',
    });
    expect(resolvedRevoked).toContain('Personal Base');
    expect(resolvedRevoked).toContain('Project rule');
    expect(resolvedRevoked).not.toContain('Warm Secret');

    docAllowed = true;
    online = false;
    const resolvedOffline = await resolveEffectiveIdentityPrompt({ name: 'sess-1', projectName: 'proj' }, {
      boundServerId: async () => 'srv-1',
    });
    expect(resolvedOffline).toContain('Personal Base');
    expect(resolvedOffline).toContain('Project rule');
    expect(resolvedOffline).not.toContain('Warm Secret');

    resetIdentityStoreCacheForTests();
    resetSessionIdentityResolverCacheForTests();
    seedStoreSession('sess-1');
    const afterRestartOffline = await resolveEffectiveIdentityPrompt({ name: 'sess-1', projectName: 'proj' }, {
      boundServerId: async () => 'srv-1',
    });
    expect(afterRestartOffline).toContain('Personal Base');
    expect(afterRestartOffline).toContain('Project rule');
    expect(afterRestartOffline).not.toContain('Warm Secret');
  });

  it('counterexample (a): revocation between resolve and apply falls back to plainPrompt in syncSessionIdentities & syncSessionIdentity', async () => {
    const home = makeHome();
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();

    const sessA = seedStoreSession('sess-a');
    const sessB = seedStoreSession('sess-b');
    const singleSess = seedStoreSession('sess-c');

    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Static Rule\n[CloudDoc: Doc 1 | id=cdoc_1] Secret Sync Body',
      contentHash: 'h-sync-race',
      revision: 1,
      updatedAt: Date.now(),
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: ['sess-a', 'sess-b'],
    });

    const sessions = [sessA, sessB];
    const appliedPrompts: Array<{ name: string; prompt: string | undefined }> = [];

    await syncSessionIdentities({
      listLocalSessions: () => sessions,
      boundServerId: async () => 'srv-1',
      fetchAuthorizedCloudDocIds: async () => new Set(['cdoc_1']),
      applyIdentity: (name, prompt) => {
        appliedPrompts.push({ name, prompt });
        const rec = sessions.find((s) => s.name === name);
        if (rec) rec.appliedIdentityHash = identityPromptHash(prompt);
        if (name === 'sess-a') {
          invalidateSharedMemoryAcl();
        }
        return { applied: true };
      },
    });

    const appliedB = appliedPrompts.find((p) => p.name === 'sess-b');
    expect(appliedB).toBeDefined();
    expect(appliedB?.prompt).toContain('Static Rule');
    expect(appliedB?.prompt).not.toContain('Secret Sync Body');

    setLiveProtectedUserIdentityOverlay({
      content: '[CloudDoc: Doc 1 | id=cdoc_1] Secret Single Body',
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: new Set(['sess-c']),
    });
    const singleApplied: Array<string | undefined> = [];
    await syncSessionIdentity('sess-c', {
      listLocalSessions: () => [singleSess],
      boundServerId: async () => 'srv-1',
      fetchAuthorizedCloudDocIds: async () => {
        invalidateSharedMemoryAcl();
        return new Set(['cdoc_1']);
      },
      applyIdentity: (_name, prompt) => {
        singleApplied.push(prompt);
        return { applied: true };
      },
    });
    expect(singleApplied).toHaveLength(1);
    expect(singleApplied[0]).toContain('Static Rule');
    expect(singleApplied[0]).not.toContain('Secret Single Body');
  });

  // Keep real session-manager import tests BEFORE tests that doMock('../../src/agent/session-manager.js')
  // to avoid a Vitest ModuleRunner deadlock when re-evaluating circular session-manager edges after doUnmock+resetModules.
  it('counterexample (e/f): main transport launch & applyEffectiveSessionIdentity drop protected CloudDocs on mid-initialize revocation', async () => {
    vi.resetModules();
    const home = makeHome('imcodes-unitb-transport-');
    vi.stubEnv('IMCODES_HOME', home);
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const rawBody = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      const targets = Array.isArray(rawBody?.targets)
        ? (rawBody.targets as Array<{ sessionName: string }>).map((t) => t.sessionName)
        : ['deck_tx_brain'];
      return new Response(JSON.stringify({
        allowedDocIds: ['cdoc_tx'],
        authorizedSessionNames: targets,
        targets: targets.map((sessionName) => ({ sessionName, authorized: true, allowedDocIds: ['cdoc_tx'] })),
      }), { status: 200 });
    }) as unknown as typeof fetch);

    const store = new Map<string, SessionRecord>();
    let runtimeIdentityPrompt: string | undefined;
    const setIdentityPromptMock = vi.fn((p: string | { prompt: string | undefined } | undefined) => {
      runtimeIdentityPrompt = typeof p === 'string' || p === undefined ? p : p.prompt;
    });
    const refreshIdentityPromptMock = vi.fn();

    vi.doMock('../../src/store/session-store.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../src/store/session-store.js')>();
      return {
        ...actual,
        listSessions: vi.fn(() => [...store.values()]),
        getSession: vi.fn((name: string) => store.get(name) ?? null),
        upsertSession: vi.fn((rec: SessionRecord) => { store.set(rec.name, rec); }),
        removeSession: vi.fn((name: string) => { store.delete(name); }),
        updateSessionState: vi.fn(),
      };
    });
    vi.doMock('../../src/agent/provider-registry.js', () => {
      const codexProvider = { id: 'codex-sdk', connectionMode: 'local-sdk', capabilities: {} };
      return {
        ensureProviderConnected: vi.fn(async () => codexProvider),
        getProvider: vi.fn(() => codexProvider),
        connectProvider: vi.fn(async () => {}),
        isCurrentProvider: vi.fn(() => true),
        setProviderRegistryServerLink: vi.fn(),
        disconnectAll: vi.fn(async () => {}),
      };
    });
    vi.doMock('../../src/agent/transport-session-runtime.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../src/agent/transport-session-runtime.js')>();
      return {
        ...actual,
        TransportSessionRuntime: vi.fn().mockImplementation(() => {
        const base: Record<string, unknown> = {
          providerSessionId: 'psid-1',
          initialize: vi.fn(async (cfg: { identityPrompt?: string }) => {
            runtimeIdentityPrompt = cfg.identityPrompt;
            const acl = await import('../../src/daemon/shared-context-acl-state.js');
            acl.invalidateSharedMemoryAcl();
          }),
          setIdentityPrompt: setIdentityPromptMock,
          refreshIdentityPrompt: refreshIdentityPromptMock,
          setPendingHandoffConsumedHandler: vi.fn(),
          kill: vi.fn(async () => {}),
          onSessionInfo: vi.fn(),
        };
        return new Proxy(base, {
          get(target, prop) {
            if (prop === 'then') return undefined;
            if (prop in target) return target[prop as string];
            if (typeof prop === 'string') {
              target[prop] = vi.fn();
              return target[prop];
            }
            return undefined;
          },
        });
      }),
      };
    });
    vi.doMock('../../src/daemon/session-resource-service.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../src/daemon/session-resource-service.js')>();
      return {
        ...actual,
        registerTransportSessionResource: vi.fn(async () => {}),
        releaseSessionChildResources: vi.fn(async () => ({ released: 0, failed: 0 })),
      };
    });
    vi.doMock('../../src/daemon/transport-relay.js', () => ({ wireProviderToRelay: vi.fn(), broadcastProviderStatus: vi.fn() }));
    vi.doMock('../../src/daemon/timeline-emitter.js', () => ({
      timelineEmitter: { emit: vi.fn(), on: vi.fn(() => () => {}), epoch: 0 },
    }));
    vi.doMock('../../src/daemon/codex-runtime-config.js', () => ({ getCodexRuntimeConfig: vi.fn(async () => ({})) }));
    vi.doMock('../../src/agent/structured-session-bootstrap.js', () => ({ resolveStructuredSessionBootstrap: vi.fn(async (x: unknown) => x) }));
    vi.doMock('../../src/agent/session-auth-context.js', () => ({ resolveLaunchAuthContext: vi.fn(async () => undefined) }));
    vi.doMock('../../src/agent/runtime-context-bootstrap.js', () => ({
      resolveTransportContextBootstrap: vi.fn(async () => ({ namespace: undefined, diagnostics: [] })),
      buildTransportStartupMemory: vi.fn(async () => undefined),
    }));
    vi.doMock('../../src/context/materialization-coordinator.js', () => ({
      materializeMasterSummary: vi.fn(async () => {}),
    }));

    const { handleSessionIdentityPush: pushInMod } = await import('../../src/daemon/session-identity-server-sync.js');
    const { __resetSharedMemoryAclStateForTests: resetAclInMod, getSharedMemoryAclEpoch: getAclInMod } =
      await import('../../src/daemon/shared-context-acl-state.js');
    const {
      captureIdentityAuthorizationSnapshot: snapInMod,
      resetSessionIdentityResolverCacheForTests: resetResolverInMod,
    } = await import('../../src/daemon/session-identity-resolver.js');
    const { resetIdentityStoreCacheForTests: resetStoreInMod } = await import('../../src/daemon/session-identity-local-store.js');
    const { applyEffectiveSessionIdentity, launchTransportSession, setSessionEventCallback, setSessionPersistCallback } =
      await import('../../src/agent/session-manager.js');

    resetAclInMod();
    resetResolverInMod();
    resetStoreInMod();
    setSessionEventCallback(() => {});
    setSessionPersistCallback(async () => {});

    await pushInMod({
      scope: 'user',
      content: 'Transport Static\n[CloudDoc: Transport Doc | id=cdoc_tx] Transport Secret',
      contentHash: 'h-tx',
      revision: 1,
      updatedAt: Date.now(),
      aclEpoch: getAclInMod(),
      authorizedSessionNames: ['deck_tx_brain'],
    });

    await launchTransportSession({
      name: 'deck_tx_brain',
      projectName: 'txproj',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: home,
      fresh: true,
    });

    expect(setIdentityPromptMock).toHaveBeenCalled();
    expect(runtimeIdentityPrompt).toContain('Transport Static');
    expect(runtimeIdentityPrompt).not.toContain('Transport Secret');
    expect(store.get('deck_tx_brain')?.appliedIdentityHash).toBe(identityPromptHash(runtimeIdentityPrompt));

    const snap = snapInMod();
    const aclMod = await import('../../src/daemon/shared-context-acl-state.js');
    aclMod.invalidateSharedMemoryAcl();
    applyEffectiveSessionIdentity(
      'deck_tx_brain',
      'Transport Static\n[CloudDoc: Transport Doc | id=cdoc_tx] Transport Secret',
      { refresh: true, plainPrompt: 'Transport Static', authorizationSnapshot: snap },
    );
    expect(runtimeIdentityPrompt).toBe('Transport Static');
    expect(store.get('deck_tx_brain')?.appliedIdentityHash).toBe(identityPromptHash('Transport Static'));
  });

  it('counterexample (e): process subsession start re-checks after postLaunch inside private writer critical section with zero temp files', async () => {
    vi.resetModules();
    const privateWrites: Array<{ session: string; text: string }> = [];
    const sendKeysCalls: Array<{ session: string; text: string }> = [];
    const upserted: SessionRecord[] = [];
    const subHome = makeHome('imcodes-unitb-sub-');

    vi.doMock('../../src/agent/tmux.js', () => ({
      newSession: vi.fn(async () => {}),
      killSession: vi.fn(async () => {}),
      sessionExists: vi.fn(async () => false),
      getPaneId: vi.fn(async () => '%1'),
      sendKeys: vi.fn(async (session: string, text: string) => {
        sendKeysCalls.push({ session, text });
      }),
      preparePrivateInputWriter: vi.fn(async (session: string) => (text: string) => {
        privateWrites.push({ session, text });
      }),
      sendKey: vi.fn(async () => {}),
      capturePane: vi.fn(async () => []),
      isPaneAlive: vi.fn(async () => true),
    }));
    vi.doMock('../../src/agent/session-manager.js', () => ({
      getDriver: vi.fn(() => ({
        buildLaunchCommand: vi.fn(() => 'claude --session-id sub-1'),
        buildResumeCommand: vi.fn(() => 'claude --resume sub-1'),
        postLaunch: vi.fn(async () => {
          const acl = await import('../../src/daemon/shared-context-acl-state.js');
          acl.invalidateSharedMemoryAcl();
        }),
      })),
      launchTransportSession: vi.fn(async () => {}),
      getTransportRuntime: vi.fn(() => null),
      stopTransportRuntimeSession: vi.fn(async () => {}),
    }));
    vi.doMock('../../src/store/session-store.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../src/store/session-store.js')>();
      return {
        ...actual,
        getSession: vi.fn((name: string) => upserted.find((r) => r.name === name)),
        upsertSession: vi.fn((rec: SessionRecord) => {
          const idx = upserted.findIndex((r) => r.name === rec.name);
          if (idx >= 0) upserted[idx] = rec;
          else upserted.push(rec);
        }),
        removeSession: vi.fn(),
        listSessions: vi.fn(() => []),
        updateSessionState: vi.fn(),
      };
    });
    vi.doMock('../../src/daemon/session-resource-service.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../src/daemon/session-resource-service.js')>();
      return {
        ...actual,
        registerTmuxSessionResource: vi.fn(async () => {}),
        releaseSessionResources: vi.fn(async () => ({ released: 0, failed: 0 })),
        closeSubSessionResources: vi.fn(async () => ({ ok: true, failures: [] })),
      };
    });
    vi.doMock('../../src/daemon/terminal-streamer.js', () => ({
      terminalStreamer: { rebindSession: vi.fn(async () => {}), stopSession: vi.fn() },
    }));
    vi.doMock('../../src/agent/agent-version.js', () => ({ getAgentVersion: vi.fn(async () => '1.0.0') }));
    vi.doMock('../../src/agent/structured-session-bootstrap.js', () => ({
      resolveStructuredSessionBootstrap: vi.fn(async () => ({ ccSessionId: 'sub-1' })),
    }));
    vi.doMock('../../src/daemon/jsonl-watcher.js', () => ({
      preClaimFile: vi.fn(),
      findJsonlPathBySessionId: vi.fn(() => '/tmp/sub-1.jsonl'),
      startWatchingFile: vi.fn(),
      isWatching: vi.fn(() => false),
      ensureClaudeSessionFile: vi.fn(async () => {}),
    }));
    vi.doMock('../../src/daemon/native-collaboration-guard.js', () => ({
      isNativeAgentFenceRequiredForLaunch: vi.fn(() => false),
    }));
    vi.doMock('../../src/agent/native-agent-fence.js', () => ({
      processLaunchFence: vi.fn(() => ({ mode: 'none' })),
    }));
    vi.doMock('../../src/daemon/restart-continuation.js', () => ({
      claimProcessRestartContinuationRecovery: vi.fn(() => () => {}),
      consumeRestartContinuation: vi.fn(),
      dispatchProcessRestartContinuation: vi.fn(async () => {}),
      hasActiveProcessRestartContinuationRecovery: vi.fn(() => false),
      retireRestartContinuation: vi.fn(),
    }));
    vi.doMock('../../src/daemon/timeline-emitter.js', () => ({
      timelineEmitter: { emit: vi.fn(), forgetSession: vi.fn() },
    }));
    vi.doMock('../../src/daemon/session-error.js', () => ({
      emitSessionEvent: vi.fn(),
      emitSessionPersist: vi.fn(),
    }));
    vi.doMock('../../src/daemon/subsession-sync.js', () => ({
      syncSubSessionStart: vi.fn(async () => {}),
    }));

    vi.stubEnv('IMCODES_HOME', subHome);
    const { setLiveProtectedUserIdentityOverlay: setOverlayInMod, resetSessionIdentityResolverCacheForTests: resetResolverInMod } =
      await import('../../src/daemon/session-identity-resolver.js');
    const { __resetSharedMemoryAclStateForTests: resetAclInMod, getSharedMemoryAclEpoch: getAclInMod } =
      await import('../../src/daemon/shared-context-acl-state.js');
    const { startSubSession } = await import('../../src/daemon/subsession-manager.js');

    resetAclInMod();
    resetResolverInMod();
    setOverlayInMod({
      content: '[CloudDoc: Sub Secret | id=cdoc_sub] Top secret',
      aclEpoch: getAclInMod(),
      authorizedSessionNames: new Set(['deck_sub_race1']),
    });

    await startSubSession({
      id: 'race1',
      type: 'claude-code',
      cwd: '/tmp/proj',
      identityPrompt: 'Sub Base Rule\n[CloudDoc: Sub Secret | id=cdoc_sub] Top secret',
    });

    await vi.waitFor(() => {
      expect(privateWrites).toHaveLength(1);
    });
    expect(sendKeysCalls).toHaveLength(0);
    expect(privateWrites[0]?.text).toContain('Sub Base Rule');
    expect(privateWrites[0]?.text).not.toContain('Top secret');
    expect(privateWrites[0]?.text).not.toContain('cdoc_sub');
    expect(upserted[0]?.appliedIdentityHash).toBe(identityPromptHash('Sub Base Rule'));
  });

  it('Round 2 P0 1: SQLite startup cleanup runs atomically inside BEGIN IMMEDIATE so concurrent writer revisions are preserved', async () => {
    const home = makeHome('imcodes-unitb-sqlite-atomic-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();

    const dbPath = localSessionIdentityDbPath();
    // Seed an older pre-sanitization SQLite database on connection #1
    const seedDb = new DatabaseSync(dbPath);
    seedDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS session_identity_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_identity_profiles (
        scope TEXT NOT NULL, scope_key TEXT NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL,
        revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, source TEXT NOT NULL, source_file TEXT,
        PRIMARY KEY (scope, scope_key)
      );
    `);
    seedDb.prepare(`
      INSERT INTO session_identity_profiles (scope, scope_key, content, content_hash, revision, updated_at, source)
      VALUES ('session', 'srv-1:s1', '[CloudDoc: Old | id=cdoc_1] Stale Secret', 'h1', 1, 100, 'web')
    `).run();

    // Simulate a second concurrent writer updating 'session' row to a clean new revision (rev=2) BEFORE cleanup reads inside BEGIN IMMEDIATE
    const concurrentDb = new DatabaseSync(dbPath);
    concurrentDb.exec('PRAGMA busy_timeout = 5000;');
    concurrentDb.prepare(`
      INSERT OR REPLACE INTO session_identity_profiles (scope, scope_key, content, content_hash, revision, updated_at, source)
      VALUES ('session', 'srv-1:s1', 'Clean Concurrent Session Rule', 'h2', 2, 200, 'web')
    `).run();
    concurrentDb.prepare(`
      INSERT INTO session_identity_profiles (scope, scope_key, content, content_hash, revision, updated_at, source)
      VALUES ('project', 'proj-1', 'Project Base\n[CloudDoc: P | id=cdoc_2] Dirty Project Secret', 'h3', 1, 201, 'web')
    `).run();
    concurrentDb.close();
    seedDb.close();

    // Opening the local store runs sanitizeStoredProtectedCloudDocs inside BEGIN IMMEDIATE (reads + updates under one write lock)
    const loadedSession = await getLocalSessionIdentityProfile('session', 'srv-1:s1');
    const loadedProject = await getLocalSessionIdentityProfile('project', 'proj-1');
    expect(loadedSession?.content).toBe('Clean Concurrent Session Rule');
    expect(loadedSession?.revision).toBe(2);
    expect(loadedProject?.content).toBe('Project Base');
  });

  it('Round 2 P0 2: enforces server-confirmed instance/actor binding, rejects mismatched/unconfirmed responses, and supports valid transport restart', async () => {
    const home = makeHome('imcodes-unitb-p02-binding-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    const rec = seedStoreSession('sess-restart', { runtimeType: 'transport' });
    const mockRuntime = {
      getTurnOriginSummary: () => ({ state: 'owner' as const, actorUserId: null, authority: 'owner-tok-1' }),
    };

    setLiveProtectedUserIdentityOverlay({
      content: 'Static\n[CloudDoc: D1 | id=cdoc_1] Restart Secret',
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: new Set(['sess-restart']),
    });
    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'Static', source: 'web', skipReport: true });

    // 1. Server omitting instance/epoch confirmation in targets -> fail closed
    mockBatchAuthFetch(() => ({
      allowedDocIds: ['cdoc_1'],
      authorizedSessionNames: ['sess-restart'],
      targets: [{ sessionName: 'sess-restart', authorized: true, allowedDocIds: ['cdoc_1'] }],
    }));
    const unconfirmedServer = await resolveEffectiveIdentityPromptWithSnapshot(
      { name: 'sess-restart', sessionInstanceId: rec.sessionInstanceId, runtimeEpoch: rec.runtimeEpoch, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(unconfirmedServer.prompt).not.toContain('Restart Secret');

    // 2. Legitimate transport restart (new runtimeEpoch before upsertSession) with formal launchToken SUCCEEDS
    mockBatchAuthFetch(() => ({ allowedDocIds: ['cdoc_1'] }));
    const nextEpoch = 'epoch-restarted-2';
    const launchToken = registerIdentityLaunchBinding({
      sessionName: 'sess-restart',
      sessionInstanceId: rec.sessionInstanceId!,
      runtimeEpoch: nextEpoch,
      priorRuntimeEpoch: rec.runtimeEpoch,
      runtimeType: 'transport',
      runtime: mockRuntime,
    });
    const restarted = await resolveEffectiveIdentityPromptWithSnapshot(
      {
        name: 'sess-restart',
        sessionInstanceId: rec.sessionInstanceId,
        runtimeEpoch: nextEpoch,
        runtime: mockRuntime,
        launchToken,
      },
      { boundServerId: async () => 'srv-1' },
    );
    expect(restarted.prompt).toContain('Restart Secret');
    expect(restarted.snapshot.targetBinding).toMatchObject({
      sessionName: 'sess-restart',
      sessionInstanceId: rec.sessionInstanceId,
      runtimeEpoch: nextEpoch,
      actorKind: 'owner',
    });

    // 3. Actor switch (owner -> participant) between resolve and final materialization fails closed to plainPrompt!
    const partRuntime = {
      getTurnOriginSummary: () => ({ state: 'participant' as const, actorUserId: 'user-p2', authority: 'sma-tok-2' }),
    };
    const afterActorSwitch = enforceCurrentAuthorizationOnPrompt(
      restarted,
      restarted.snapshot,
      {
        sessionName: 'sess-restart',
        sessionInstanceId: rec.sessionInstanceId,
        runtimeEpoch: nextEpoch,
        runtime: partRuntime,
        launchToken,
      },
    );
    expect(afterActorSwitch).toContain('Static');
    expect(afterActorSwitch).not.toContain('Restart Secret');
    clearIdentityLaunchBinding('sess-restart', launchToken);

    // 4. Without launchToken, mismatched runtimeEpoch fails closed
    const badEpoch = await resolveEffectiveIdentityPromptWithSnapshot(
      { name: 'sess-restart', sessionInstanceId: rec.sessionInstanceId, runtimeEpoch: nextEpoch, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(badEpoch.prompt).not.toContain('Restart Secret');
  });

  it('Round 2 P0 3: real HermesAcpProvider re-materializes outbound prompt after deferred model confirmation wait so mid-wait revocation drops protected content', async () => {
    const home = makeHome('imcodes-unitb-hermes-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    const { HermesAcpProvider } = await import('../../src/agent/providers/hermes-acp.js');
    const { KimiSdkProvider } = await import('../../src/agent/providers/kimi-sdk.js');
    const { dispatchSharedContextSend: freshDispatchSharedContextSend } = await import('../../src/agent/transport-runtime-assembly.js');

    let currentIdentityPrompt = 'Hermes Plain Rule\n[CloudDoc: D1 | id=cdoc_1] Hermes Secret';
    let releaseModelConfirm!: () => void;
    const modelConfirmGate = new Promise<void>((resolve) => {
      releaseModelConfirm = resolve;
    });

    const capturedPromptTexts: string[] = [];
    const provider = new HermesAcpProvider();
    const rawConn = {
      newSession: vi.fn().mockResolvedValue({ sessionId: 'acp-hermes-1', models: { currentModelId: 'custom:glm:m1' } }),
      unstable_setSessionModel: vi.fn().mockResolvedValue(undefined),
      prompt: vi.fn().mockImplementation(async (params: { prompt: Array<{ type: string; text?: string }> }) => {
        capturedPromptTexts.push(params.prompt[0]?.text ?? '');
        return { stopReason: 'end_turn' };
      }),
    };
    (provider as any).connection = rawConn;
    const wrapped = (provider as any).connection;
    (provider as any).sessionContextWindows.set('hermes-route-1', 128_000);
    (provider as any).sessionPresetSlugs.set('hermes-route-1', 'glm');
    (provider as any).sessions.set('hermes-route-1', {
      routeId: 'hermes-route-1',
      cwd: home,
      acpSessionId: 'acp-hermes-1',
      loaded: true,
      modeApplied: true,
      promptInFlight: false,
      promptSubmittedGeneration: 0,
      activePromptAdmissions: new Map(),
      turnGeneration: 1,
      settledGeneration: 0,
      replaying: false,
      cancelled: false,
      currentMessageId: null,
      currentText: '',
      toolCalls: new Map(),
      emittedToolSignatures: new Map(),
      lastStatusSignature: null,
      model: 'custom:glm:m1',
    });
    (provider as any).registerAcpRoute('acp-hermes-1', 'hermes-route-1');
    provider.setRouteModelConfirmAwaiter('hermes-route-1', async () => {
      await modelConfirmGate;
      return 'Authoritative runtime model: m2.';
    });

    // Spy KimiSdkProvider.prototype.send to forward the exact payload blocks into wrapped.prompt
    const kimiSpy = vi.spyOn(KimiSdkProvider.prototype, 'send').mockImplementation(async (_sid, payload) => {
      const text = typeof payload === 'string'
        ? payload
        : `${payload.sessionSystemText ?? ''}\n\n${payload.assembledMessage}`;
      await wrapped.prompt({
        sessionId: 'acp-hermes-1',
        prompt: [{ type: 'text', text }],
      });
    });

    try {
      const sendPromise = freshDispatchSharedContextSend(provider, 'hermes-route-1', {
        userMessage: 'Please verify outbound model gate',
        systemPrompt: 'Authoritative runtime model: m1.',
        identityPrompt: currentIdentityPrompt,
      }, {
        resolveIdentityBeforeSend: () => currentIdentityPrompt,
      });

      // Wait until dispatchSharedContextSend enters wrapped.prompt -> modelConfirmGate
      await vi.waitFor(() => {
        expect(kimiSpy).toHaveBeenCalledTimes(1);
      });

      // Revoke identity while awaiting Hermes model confirmation!
      currentIdentityPrompt = 'Hermes Plain Rule';
      releaseModelConfirm();
      await sendPromise;

      expect(capturedPromptTexts).toHaveLength(1);
      expect(capturedPromptTexts[0]).toContain('Hermes Plain Rule');
      expect(capturedPromptTexts[0]).toContain('Authoritative runtime model: m2.');
      expect(capturedPromptTexts[0]).not.toContain('Hermes Secret');
    } finally {
      kimiSpy.mockRestore();
      await provider.disconnect().catch(() => {});
    }
  });

  it('Round 2 P0 4: recovers on identical-text re-auth, ignores delayed old frame after recovery, and isolates single-target revocation in a batch', async () => {
    const home = makeHome('imcodes-unitb-p04-recovery-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    const recA = seedStoreSession('sess-rec-a', {
      runtimeType: 'transport',
      contextNamespace: { scope: 'org_shared', enterpriseId: 'ent-1', projectId: 'p1' },
    });
    const recB = seedStoreSession('sess-rec-b', {
      runtimeType: 'transport',
      contextNamespace: { scope: 'org_shared', enterpriseId: 'ent-2', projectId: 'p2' },
    });
    const rtA = {
      getTurnOriginSummary: () => ({ state: 'participant' as const, actorUserId: 'user-a', authority: 'tok-a' }),
    };
    const rtB = {
      getTurnOriginSummary: () => ({ state: 'participant' as const, actorUserId: 'user-b', authority: 'tok-b' }),
    };
    mockBatchAuthFetch(() => ({ allowedDocIds: ['cdoc_1'] }));

    const runtimeA = new TransportSessionRuntime({
      id: 'hermes',
      connectionMode: 'persistent',
      sessionOwnership: 'provider',
      capabilities: {
        streaming: true,
        toolCalling: false,
        approval: false,
        sessionRestore: false,
        multiTurn: true,
        attachments: false,
        contextSupport: 'full-normalized-context-injection',
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
      send: vi.fn(),
      cancel: vi.fn(),
      createSession: vi.fn().mockResolvedValue('provider-rec-a'),
      endSession: vi.fn(),
      onDelta: () => () => undefined,
      onComplete: () => () => undefined,
      onError: () => () => undefined,
      onApprovalRequest: () => undefined,
      onStatus: () => () => undefined,
      onUsage: () => () => undefined,
      onToolCall: () => () => undefined,
      respondApproval: vi.fn().mockResolvedValue(undefined),
    } as never, recA.name);
    let currentPromptA: string | undefined;
    (runtimeA as any)._sessionIdentity = { sessionName: recA.name, label: recA.name };
    (runtimeA as any)._identityInstanceId = recA.sessionInstanceId;
    (runtimeA as any)._identityRuntimeEpoch = recA.runtimeEpoch;
    (runtimeA as any).getTurnOriginSummary = rtA.getTurnOriginSummary;

    const sameBody = 'Static Base\n[CloudDoc: D1 | id=cdoc_1] Identical Body Secret';

    // 1. Initial push (rev=5) -> resolve & apply to runtimeA
    await handleSessionIdentityPush({
      scope: 'user',
      content: sameBody,
      contentHash: 'h-same',
      revision: 5,
      updatedAt: 500,
      aclEpoch: 1,
      authorizedSessionNames: ['sess-rec-a', 'sess-rec-b'],
    });
    const initial = await resolveEffectiveIdentitiesWithSnapshot(
      [
        { ...recA, runtime: runtimeA as never },
        { ...recB, runtime: rtB },
      ],
      { boundServerId: async () => 'srv-1' },
    );
    const proofA1 = initial.proofs.get('sess-rec-a')!;
    const detailA1 = initial.details.get('sess-rec-a')!;
    expect(detailA1.prompt).toContain('Identical Body Secret');
    expect(initial.details.get('sess-rec-b')?.prompt).toContain('Identical Body Secret');
    runtimeA.setIdentityPrompt({ prompt: detailA1.prompt, plainPrompt: detailA1.plainPrompt, snapshot: proofA1 });
    recordAppliedSessionIdentityProof(recA.name, proofA1);
    upsertSession({ ...recA, appliedIdentityHash: detailA1.hash });

    // 2. Scoped invalidation ONLY on participant user-a / ent-1 while runtimeA keeps its stale store hash!
    invalidateSharedMemoryAcl(undefined, { actorUserId: 'user-a', enterpriseId: 'ent-1' });
    currentPromptA = (runtimeA as any).resolveCurrentTurnIdentityPrompt();
    expect(currentPromptA).toContain('Static Base');
    expect(currentPromptA).not.toContain('Identical Body Secret');
    // Batch resolution still preserves sess-rec-b even though sess-rec-a is revoked!
    const batchDuringRevoke = await resolveEffectiveIdentitiesWithSnapshot(
      [
        { ...recA, runtime: runtimeA as never },
        { ...recB, runtime: rtB },
      ],
      { boundServerId: async () => 'srv-1' },
    );
    expect(batchDuringRevoke.details.get('sess-rec-a')?.prompt).toContain('Static Base');
    expect(batchDuringRevoke.details.get('sess-rec-a')?.prompt).not.toContain('Identical Body Secret');
    expect(batchDuringRevoke.details.get('sess-rec-b')?.prompt).toContain('Identical Body Secret');

    // 3. Server re-authorizes with the EXACT SAME BODY (rev=6, same contentHash & prompt hash!)
    await handleSessionIdentityPush({
      scope: 'user',
      content: sameBody,
      contentHash: 'h-same',
      revision: 6,
      updatedAt: 600,
      aclEpoch: 2,
      authorizedSessionNames: ['sess-rec-a', 'sess-rec-b'],
    });
    // Late out-of-order delayed push (rev=5, aclEpoch=1) arrives AFTER rev=6 recovery -> ignored WITHOUT clearing rev=6 overlay!
    await handleSessionIdentityPush({
      scope: 'user',
      content: sameBody,
      contentHash: 'h-same',
      revision: 5,
      updatedAt: 500,
      aclEpoch: 1,
      authorizedSessionNames: ['sess-rec-a', 'sess-rec-b'],
    });
    expect(getLiveProtectedUserIdentityOverlay()?.serverRevision).toBe(6);

    // syncSessionIdentities detects proof change even when store appliedIdentityHash matched H(sameBody), and restores runtimeA!
    upsertSession({ ...getSession('sess-rec-a')!, appliedIdentityHash: detailA1.hash });
    const sessionsList = [{ ...getSession('sess-rec-a')!, runtime: runtimeA as never }];
    const reapplied: string[] = [];
    const syncRes = await syncSessionIdentities({
      listLocalSessions: () => sessionsList,
      boundServerId: async () => 'srv-1',
      applyIdentity: (_name, prompt, opts) => {
        reapplied.push(prompt ?? '');
        runtimeA.setIdentityPrompt({
          prompt,
          plainPrompt: opts?.plainPrompt,
          snapshot: opts?.authorizationSnapshot ?? null,
        });
        return { applied: true };
      },
    });
    expect(syncRes.changed).toBe(1);
    expect(reapplied[0]).toContain('Identical Body Secret');
    expect((runtimeA as any).resolveCurrentTurnIdentityPrompt()).toContain('Identical Body Secret');
  });

  it('Round 3 P0 1a: KimiV2Provider (default kimi-sdk registry adapter) sends protected identity when valid and drops to plain on mid-wait revocation before prompt RPC', async () => {
    const home = makeHome('imcodes-unitb-kv2-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    const { KimiV2Provider } = await import('../../src/agent/providers/kimi-v2.js');
    const { dispatchSharedContextSend: freshDispatch } = await import('../../src/agent/transport-runtime-assembly.js');

    const rec = seedStoreSession('sess-kv2', { runtimeType: 'transport', agentType: 'kimi-sdk', state: 'running' });
    const mockRuntime = {
      getTurnOriginSummary: () => ({ state: 'owner' as const, actorUserId: null, authority: 'owner-kv2' }),
    };
    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'KimiV2 Plain Rule', source: 'web', skipReport: true });
    setLiveProtectedUserIdentityOverlay({
      content: 'KimiV2 Plain Rule\n[CloudDoc: D1 | id=cdoc_1] KimiV2 Secret',
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: new Set(['sess-kv2']),
    });
    mockBatchAuthFetch(() => ({ allowedDocIds: ['cdoc_1'], aclEpoch: getSharedMemoryAclEpoch() }));
    const resolved = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...rec, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(resolved.prompt).toContain('KimiV2 Secret');
    expect(resolved.snapshot.confirmedTargetAuthorization?.allowedDocIds).toEqual(['cdoc_1']);

    const capturedPrompts: string[] = [];
    let releaseNewSession: (() => void) | null = null;
    const provider = new KimiV2Provider();
    const fakeChild = new EventEmitter();
    const fakeConnection = {
      newSession: vi.fn().mockImplementation(async () => {
        if (releaseNewSession) {
          await new Promise<void>((resolve) => {
            const done = resolve;
            const prev = releaseNewSession!;
            releaseNewSession = () => { prev(); done(); };
          });
        }
        return { sessionId: `acp-kv2-${Date.now()}` };
      }),
      prompt: vi.fn().mockImplementation(async (params: { prompt: Array<{ type: string; text?: string }> }) => {
        capturedPrompts.push(params.prompt[0]?.text ?? '');
        return { stopReason: 'end_turn' };
      }),
    };
    const fakeEntry = {
      routeKey: 'kv2-route-key',
      child: fakeChild,
      connection: fakeConnection,
      caps: { promptImageSupported: false, sessionResumeSupported: false, loadSessionSupported: false, sessionListSupported: false, forkSupported: false },
      generation: 1,
      inFlightUses: 0,
      teardownWhenIdle: false,
      activePresetShareDir: null,
    };
    (provider as any).connections.set('kv2-route-key', fakeEntry);
    (provider as any).ensureConnected = vi.fn().mockResolvedValue({ entry: fakeEntry, connection: fakeConnection });

    await provider.createSession({
      sessionKey: 'kv2-route',
      sessionName: 'sess-kv2',
      cwd: home,
      identityPrompt: resolved.prompt,
      identityPlainPrompt: resolved.plainPrompt,
      identityAuthSnapshot: resolved.snapshot,
    });
    expect(resolved.prompt).toContain('KimiV2 Secret');

    // Reset providerSessionId so send() enters ensureSessionReady -> newSession await gate before prepareTurnPromptBlocks
    const st = (provider as any).sessions.get('kv2-route');
    st.providerSessionId = '';
    st.systemTextInjected = false;

    const liveResolve = () => materializeSessionIdentityPrompt(
      { prompt: resolved.prompt, plainPrompt: resolved.plainPrompt, proof: resolved.snapshot },
      resolved.snapshot,
      { sessionName: 'sess-kv2', runtime: mockRuntime },
    );

    // Case 1 (Positive): valid auth across await delivers protected content
    await freshDispatch(provider, 'kv2-route', {
      userMessage: 'Positive KimiV2 turn',
      identityPrompt: liveResolve(),
    }, { resolveIdentityBeforeSend: liveResolve });
    expect(capturedPrompts[0]).toContain('KimiV2 Secret');

    // Case 2 (Mid-wait revocation before connection.prompt): reset session bind and block newSession
    st.providerSessionId = '';
    st.systemTextInjected = false;
    let enteredNewSession!: () => void;
    const newSessionEntered = new Promise<void>((resolve) => { enteredNewSession = resolve; });
    let unblockNewSession!: () => void;
    fakeConnection.newSession.mockImplementationOnce(async () => {
      enteredNewSession();
      await new Promise<void>((resolve) => { unblockNewSession = resolve; });
      return { sessionId: 'acp-kv2-revoked' };
    });

    const revokedSend = freshDispatch(provider, 'kv2-route', {
      userMessage: 'Revoked KimiV2 turn',
      identityPrompt: liveResolve(),
    }, { resolveIdentityBeforeSend: liveResolve });
    await newSessionEntered;
    invalidateSharedMemoryAcl();
    unblockNewSession();
    await revokedSend;

    expect(capturedPrompts[1]).toContain('KimiV2 Plain Rule');
    expect(capturedPrompts[1]).not.toContain('KimiV2 Secret');
  });

  it('Round 3 P0 1b: CodexSdkProvider re-materializes outbound payloads right before thread/start and turn/start RPCs', async () => {
    const home = makeHome('imcodes-unitb-codex-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    const { CodexSdkProvider } = await import('../../src/agent/providers/codex-sdk.js');
    const { dispatchSharedContextSend: freshDispatch } = await import('../../src/agent/transport-runtime-assembly.js');

    const rec = seedStoreSession('sess-codex', { runtimeType: 'transport', agentType: 'codex-sdk', state: 'running' });
    const mockRuntime = {
      getTurnOriginSummary: () => ({ state: 'owner' as const, actorUserId: null, authority: 'owner-codex' }),
    };
    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'Codex Plain Rule', source: 'web', skipReport: true });
    const authorizeCodex = async () => {
      setLiveProtectedUserIdentityOverlay({
        content: 'Codex Plain Rule\n[CloudDoc: D1 | id=cdoc_1] Codex Secret',
        aclEpoch: getSharedMemoryAclEpoch(),
        authorizedSessionNames: new Set(['sess-codex']),
      });
      mockBatchAuthFetch(() => ({ allowedDocIds: ['cdoc_1'], aclEpoch: getSharedMemoryAclEpoch() }));
      return resolveEffectiveIdentityPromptWithSnapshot(
        { ...rec, runtime: mockRuntime },
        { boundServerId: async () => 'srv-1' },
      );
    };
    let resolved = await authorizeCodex();
    expect(resolved.prompt).toContain('Codex Secret');

    const liveResolve = () => materializeSessionIdentityPrompt(
      { prompt: resolved.prompt, plainPrompt: resolved.plainPrompt, proof: resolved.snapshot },
      resolved.snapshot,
      { sessionName: 'sess-codex', runtime: mockRuntime },
    );

    const provider = new CodexSdkProvider();
    (provider as any).config = {};
    const fakeChild = { stdin: { writable: true }, exitCode: null };
    (provider as any).normalChannel.child = fakeChild;
    (provider as any).normalChannel.generation = 1;
    (provider as any).refreshAppServerForLatestAuth = vi.fn().mockResolvedValue(undefined);
    (provider as any).reconcileMcpTransportConfig = vi.fn().mockResolvedValue(undefined);
    (provider as any).healImcodesMcpIfTransportDead = vi.fn().mockResolvedValue(undefined);
    (provider as any).assertImcodesDelegationReady = vi.fn().mockResolvedValue(undefined);

    const capturedThreadStarts: string[] = [];
    const capturedTurnInputs: string[] = [];
    let holdAfterThreadStart: Promise<void> | null = null;
    (provider as any).requestOnChannel = vi.fn().mockImplementation(async (_ch: unknown, method: string, params: Record<string, any>) => {
      if (method === 'thread/start') {
        capturedThreadStarts.push(String(params.baseInstructions ?? ''));
        return { thread: { id: `th-${capturedThreadStarts.length}` } };
      }
      if (method === 'turn/start') {
        capturedTurnInputs.push(String(params.input?.[0]?.text ?? ''));
        return { turn: { id: `turn-${capturedTurnInputs.length}` } };
      }
      return {};
    });
    (provider as any).prepareGeneratedImageTracking = vi.fn().mockImplementation(async () => {
      if (holdAfterThreadStart) await holdAfterThreadStart;
    });

    await provider.createSession({
      sessionKey: 'codex-route-1',
      sessionName: 'sess-codex',
      cwd: home,
    });
    const st = (provider as any).sessions.get('codex-route-1');

    // Case 1 (Positive): authorized -> thread/start carries protected identity
    await freshDispatch(provider, 'codex-route-1', {
      userMessage: 'Codex positive turn',
      identityPrompt: liveResolve(),
    }, { resolveIdentityBeforeSend: liveResolve });
    expect(capturedThreadStarts[0]).toContain('Codex Secret');
    st.runningTurnId = undefined;

    // Case 2 (Mid-wait revocation AFTER thread/start before turn/start): drops protected identity in turn/start
    let enteredTracking!: () => void;
    const trackingEntered = new Promise<void>((resolve) => { enteredTracking = resolve; });
    let releaseTracking!: () => void;
    holdAfterThreadStart = new Promise<void>((resolve) => { releaseTracking = resolve; });
    (provider as any).prepareGeneratedImageTracking.mockImplementationOnce(async () => {
      enteredTracking();
      await holdAfterThreadStart;
    });
    const revokedTurnPromise = freshDispatch(provider, 'codex-route-1', {
      userMessage: 'Codex turn revocation check',
      identityPrompt: liveResolve(),
    }, { resolveIdentityBeforeSend: liveResolve });
    await trackingEntered;
    invalidateSharedMemoryAcl();
    releaseTracking();
    await revokedTurnPromise;
    expect(capturedTurnInputs[1]).toContain('Codex Plain Rule');
    expect(capturedTurnInputs[1]).not.toContain('Codex Secret');
    st.runningTurnId = undefined;

    // Case 3 (Mid-wait revocation BEFORE thread/start): re-authorize first, pause before thread/start, revoke mid-wait
    resolved = await authorizeCodex();
    expect(resolved.prompt).toContain('Codex Secret');
    st.threadId = undefined;
    st.loaded = false;
    holdAfterThreadStart = null;
    let enteredReconcile!: () => void;
    const reconcileEntered = new Promise<void>((resolve) => { enteredReconcile = resolve; });
    let releaseReconcile!: () => void;
    (provider as any).reconcileMcpTransportConfig.mockImplementationOnce(async () => {
      enteredReconcile();
      await new Promise<void>((resolve) => { releaseReconcile = resolve; });
      return undefined;
    });
    const revokedThreadPromise = freshDispatch(provider, 'codex-route-1', {
      userMessage: 'Codex new-thread revocation check',
      identityPrompt: liveResolve(),
    }, { resolveIdentityBeforeSend: liveResolve });
    await reconcileEntered;
    invalidateSharedMemoryAcl();
    releaseReconcile();
    await revokedThreadPromise;
    expect(capturedThreadStarts[1]).toContain('Codex Plain Rule');
    expect(capturedThreadStarts[1]).not.toContain('Codex Secret');
  });

  it('Round 3 P0 1c: KimiSdkProvider re-materializes _meta before newSession/loadSession RPC and prompt blocks when revoked during native session preparation', async () => {
    const home = makeHome('imcodes-unitb-ksdk-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    const { KimiSdkProvider } = await import('../../src/agent/providers/kimi-sdk.js');
    const { dispatchSharedContextSend: freshDispatch } = await import('../../src/agent/transport-runtime-assembly.js');

    const rec = seedStoreSession('sess-ksdk', { runtimeType: 'transport', agentType: 'kimi-sdk', state: 'running' });
    const mockRuntime = {
      getTurnOriginSummary: () => ({ state: 'owner' as const, actorUserId: null, authority: 'owner-ksdk' }),
    };
    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'KimiSdk Plain Rule', source: 'web', skipReport: true });
    setLiveProtectedUserIdentityOverlay({
      content: 'KimiSdk Plain Rule\n[CloudDoc: D1 | id=cdoc_1] KimiSdk Secret',
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: new Set(['sess-ksdk']),
    });
    mockBatchAuthFetch(() => ({ allowedDocIds: ['cdoc_1'], aclEpoch: getSharedMemoryAclEpoch() }));
    const resolved = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...rec, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(resolved.prompt).toContain('KimiSdk Secret');

    const liveResolve = () => materializeSessionIdentityPrompt(
      { prompt: resolved.prompt, plainPrompt: resolved.plainPrompt, proof: resolved.snapshot },
      resolved.snapshot,
      { sessionName: 'sess-ksdk', runtime: mockRuntime },
    );

    const provider = new KimiSdkProvider({
      id: 'hermes',
      displayName: 'TestAcpMeta',
      supportsSystemPromptMeta: true,
      loadFailure: 'fallback_new',
    } as any);
    (provider as any).config = {};
    (provider as any).systemPromptMetaAppendSupported = true;
    const capturedNewSessionMeta: string[] = [];
    const capturedLoadSessionMeta: string[] = [];
    const capturedPromptTexts: string[] = [];
    const fakeConn = {
      connection: {
        writeQueue: Promise.resolve(),
        abortController: { signal: new AbortController().signal },
      },
      newSession: vi.fn().mockImplementation(async (params: { _meta?: Record<string, any> }) => {
        capturedNewSessionMeta.push(String(params._meta?.antigravity?.systemPrompt?.append ?? ''));
        return { sessionId: `acp-ksdk-${capturedNewSessionMeta.length}` };
      }),
      loadSession: vi.fn().mockImplementation(async (params: { _meta?: Record<string, any> }) => {
        capturedLoadSessionMeta.push(String(params._meta?.antigravity?.systemPrompt?.append ?? ''));
        return {};
      }),
      prompt: vi.fn().mockImplementation(async (params: { prompt: Array<{ type: string; text?: string }> }) => {
        capturedPromptTexts.push(params.prompt[0]?.text ?? '');
        return { stopReason: 'end_turn' };
      }),
    };
    (provider as any).connection = fakeConn;
    (provider as any).initPromise = Promise.resolve();
    (provider as any).startAgyBridge = vi.fn().mockResolvedValue(undefined);
    (provider as any).checkSessionCompaction = vi.fn().mockResolvedValue(undefined);

    const stateBase = {
      routeId: 'ksdk-route',
      cwd: home,
      loaded: false,
      modeApplied: true,
      promptInFlight: false,
      promptSubmittedGeneration: null,
      activePromptAdmissions: new Map(),
      activePromptGenerations: new Set<number>(),
      turnGeneration: 0,
      settledGeneration: 0,
      replaying: false,
      cancelled: false,
      currentMessageId: null,
      currentText: '',
      toolCalls: new Map(),
      emittedToolSignatures: new Map(),
      lastStatusSignature: null,
    };
    (provider as any).sessions.set('ksdk-route', { ...stateBase });

    // Case 1 (Positive): newSession._meta contains protected identity
    await freshDispatch(provider, 'ksdk-route', {
      userMessage: 'Positive ACP meta turn',
      identityPrompt: liveResolve(),
    }, { resolveIdentityBeforeSend: liveResolve });
    expect(capturedNewSessionMeta[0]).toContain('KimiSdk Secret');

    // Case 2 (Revocation during beforeNativeSessionStart before newSession RPC)
    let enteredPrepare!: () => void;
    const prepareEntered = new Promise<void>((resolve) => { enteredPrepare = resolve; });
    let releasePrepare!: () => void;
    (provider as any).sessions.set('ksdk-route', {
      ...stateBase,
      beforeNativeSessionStart: async () => {
        enteredPrepare();
        await new Promise<void>((resolve) => { releasePrepare = resolve; });
      },
    });
    const revokedSend = freshDispatch(provider, 'ksdk-route', {
      userMessage: 'Revoked ACP meta turn',
      identityPrompt: liveResolve(),
    }, { resolveIdentityBeforeSend: liveResolve });
    await prepareEntered;
    invalidateSharedMemoryAcl();
    releasePrepare();
    await revokedSend;

    expect(capturedNewSessionMeta[1]).toContain('KimiSdk Plain Rule');
    expect(capturedNewSessionMeta[1]).not.toContain('KimiSdk Secret');
    expect(capturedPromptTexts[1]).not.toContain('KimiSdk Secret');

    // Case 3 (loadSession meta path re-evaluates after mid-wait revocation)
    setLiveProtectedUserIdentityOverlay({
      content: 'KimiSdk Plain Rule\n[CloudDoc: KSDK | id=cdoc_ksdk] KimiSdk Secret',
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: new Set(['sess-ksdk']),
    });
    mockBatchAuthFetch(() => ({ allowedDocIds: ['cdoc_ksdk'], aclEpoch: getSharedMemoryAclEpoch() }));
    const resolvedForLoad = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...rec, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(resolvedForLoad.prompt).toContain('KimiSdk Secret');
    const liveResolveForLoad = () => materializeSessionIdentityPrompt(
      { prompt: resolvedForLoad.prompt, plainPrompt: resolvedForLoad.plainPrompt, proof: resolvedForLoad.snapshot },
      resolvedForLoad.snapshot,
      { sessionName: 'sess-ksdk', runtime: mockRuntime },
    );
    let enteredLoadPrepare!: () => void;
    const loadPrepareEntered = new Promise<void>((resolve) => { enteredLoadPrepare = resolve; });
    let releaseLoadPrepare!: () => void;
    (provider as any).sessions.set('ksdk-route', {
      ...stateBase,
      acpSessionId: 'existing-acp-ksdk',
      loaded: false,
      beforeNativeSessionStart: async () => {
        enteredLoadPrepare();
        await new Promise<void>((resolve) => { releaseLoadPrepare = resolve; });
      },
    });
    const revokedLoadSend = freshDispatch(provider, 'ksdk-route', {
      userMessage: 'Revoked ACP load turn',
      identityPrompt: liveResolveForLoad(),
    }, { resolveIdentityBeforeSend: liveResolveForLoad });
    await loadPrepareEntered;
    invalidateSharedMemoryAcl();
    releaseLoadPrepare();
    await revokedLoadSend;

    expect(capturedLoadSessionMeta[0]).toContain('KimiSdk Plain Rule');
    expect(capturedLoadSessionMeta[0]).not.toContain('KimiSdk Secret');
    expect(capturedPromptTexts[2]).not.toContain('KimiSdk Secret');
  });

  it('Round 3 P0 2: enforces complete per-target authorization proof without backfill and clears protected content when allowedDocIds empty or actor/instance shifts', async () => {
    const home = makeHome('imcodes-unitb-r3p02-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    const rec = seedStoreSession('sess-strict-proof', { runtimeType: 'transport' });
    const mockRuntime = {
      getTurnOriginSummary: () => ({ state: 'owner' as const, actorUserId: null, authority: 'owner-tok' }),
    };
    setLiveProtectedUserIdentityOverlay({
      content: 'Strict Plain\n[CloudDoc: D1 | id=cdoc_1] Strict Secret',
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: new Set(['sess-strict-proof']),
    });
    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'Strict Plain', source: 'web', skipReport: true });

    // 1. Complete strict confirmation -> succeeds and records confirmedTargetAuthorization
    mockBatchAuthFetch(() => ({ allowedDocIds: ['cdoc_1'] }));
    const ok = await resolveEffectiveIdentityPromptWithSnapshot(
      { name: 'sess-strict-proof', sessionInstanceId: rec.sessionInstanceId, runtimeEpoch: rec.runtimeEpoch, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(ok.prompt).toContain('Strict Secret');
    expect(ok.snapshot.confirmedTargetAuthorization).toMatchObject({
      serverId: 'srv-1',
      sessionName: 'sess-strict-proof',
      sessionInstanceId: rec.sessionInstanceId,
      runtimeEpoch: rec.runtimeEpoch,
      actorKind: 'owner',
      actorUserId: 'owner-1',
      allowedDocIds: ['cdoc_1'],
    });

    // 2. Omitting actorKind / actorUserId / target allowedDocIds / serverId / aclEpoch OR empty target allowedDocIds: [] -> plain only!
    const incompleteVariants: Array<Parameters<typeof mockBatchAuthFetch>[0]> = [
      () => ({
        allowedDocIds: ['cdoc_1'],
        targets: [{
          serverId: 'srv-1',
          sessionName: 'sess-strict-proof',
          sessionInstanceId: rec.sessionInstanceId,
          runtimeEpoch: rec.runtimeEpoch,
          actorUserId: 'owner-1',
          aclEpoch: getSharedMemoryAclEpoch(),
          authorized: true,
          allowedDocIds: ['cdoc_1'],
        }],
      }),
      () => ({
        allowedDocIds: ['cdoc_1'],
        targets: [{
          serverId: 'srv-1',
          sessionName: 'sess-strict-proof',
          sessionInstanceId: rec.sessionInstanceId,
          runtimeEpoch: rec.runtimeEpoch,
          actorKind: 'owner',
          aclEpoch: getSharedMemoryAclEpoch(),
          authorized: true,
          allowedDocIds: ['cdoc_1'],
        }],
      }),
      () => ({
        allowedDocIds: ['cdoc_1'],
        targets: [{
          serverId: 'srv-1',
          sessionName: 'sess-strict-proof',
          sessionInstanceId: rec.sessionInstanceId,
          runtimeEpoch: rec.runtimeEpoch,
          actorKind: 'owner',
          actorUserId: 'owner-1',
          aclEpoch: getSharedMemoryAclEpoch(),
          authorized: true,
        }],
      }),
      () => ({
        allowedDocIds: ['cdoc_1'],
        targets: [{
          serverId: 'srv-1',
          sessionName: 'sess-strict-proof',
          sessionInstanceId: rec.sessionInstanceId,
          runtimeEpoch: rec.runtimeEpoch,
          actorKind: 'owner',
          actorUserId: 'owner-1',
          aclEpoch: getSharedMemoryAclEpoch(),
          authorized: true,
          allowedDocIds: [],
        }],
      }),
    ];
    for (const variant of incompleteVariants) {
      mockBatchAuthFetch(variant);
      const res = await resolveEffectiveIdentityPromptWithSnapshot(
        { name: 'sess-strict-proof', sessionInstanceId: rec.sessionInstanceId, runtimeEpoch: rec.runtimeEpoch, runtime: mockRuntime },
        { boundServerId: async () => 'srv-1' },
      );
      expect(res.prompt).toContain('Strict Plain');
      expect(res.prompt).not.toContain('Strict Secret');
      expect(res.snapshot.confirmedTargetAuthorization).toBeUndefined();
    }

    // 3. Instance swap between resolve and final materialization fails closed even with complete proof!
    upsertSession({ ...rec, sessionInstanceId: 'inst-replaced' });
    const afterInstanceSwap = enforceCurrentAuthorizationOnPrompt(ok, ok.snapshot, {
      sessionName: 'sess-strict-proof',
      sessionInstanceId: 'inst-replaced',
      runtimeEpoch: rec.runtimeEpoch,
      runtime: mockRuntime,
    });
    expect(afterInstanceSwap).toContain('Strict Plain');
    expect(afterInstanceSwap).not.toContain('Strict Secret');
  });

  it('Round 4 P0 1a: default dispatch payload hands only plain identity to unwired adapters while rematerializeOutboundPayload yields live candidate', async () => {
    const home = makeHome('imcodes-unitb-r4p01a-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    const { dispatchSharedContextSend: freshDispatch, rematerializeOutboundPayload } =
      await import('../../src/agent/transport-runtime-assembly.js');

    const rec = seedStoreSession('sess-unwired', { runtimeType: 'transport', agentType: 'pi', state: 'running' });
    const mockRuntime = {
      getTurnOriginSummary: () => ({ state: 'owner' as const, actorUserId: null, authority: 'owner-unwired' }),
    };
    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'Unwired Plain', source: 'web', skipReport: true });
    setLiveProtectedUserIdentityOverlay({
      content: 'Unwired Plain\n[CloudDoc: D1 | id=cdoc_1] Unwired Secret',
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: new Set(['sess-unwired']),
    });
    mockBatchAuthFetch(() => ({ allowedDocIds: ['cdoc_1'], aclEpoch: getSharedMemoryAclEpoch() }));

    const resolved = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...rec, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(resolved.prompt).toContain('Unwired Secret');

    const receivedPayloads: any[] = [];
    const unwiredAdapter = {
      id: 'pi',
      connectionMode: 'local-sdk' as const,
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: false,
        multiTurn: true,
        attachments: false,
      },
      send: vi.fn(async (_sid: string, payload: unknown) => {
        receivedPayloads.push(payload);
      }),
    };

    const liveResolve = () => materializeSessionIdentityPrompt(
      { prompt: resolved.prompt, plainPrompt: resolved.plainPrompt, proof: resolved.snapshot },
      resolved.snapshot,
      { sessionName: 'sess-unwired', runtime: mockRuntime },
    );

    await freshDispatch(unwiredAdapter as never, 'psid-unwired', {
      userMessage: 'Direct turn to unwired adapter',
      identityPrompt: resolved.prompt,
      plainIdentityPrompt: resolved.plainPrompt,
    }, {
      resolveIdentityBeforeSend: liveResolve,
    });

    expect(receivedPayloads).toHaveLength(1);
    const serializedDefault = JSON.stringify(receivedPayloads[0]);
    expect(serializedDefault).toContain('Unwired Plain');
    expect(serializedDefault).not.toContain('Unwired Secret');

    // Wired callers using rematerializeOutboundPayload on that exact payload still obtain the live authorized secret,
    // and fall back immediately once invalidated.
    const materializedAuthorized = rematerializeOutboundPayload(receivedPayloads[0]);
    expect(materializedAuthorized.sessionSystemText).toContain('Unwired Secret');
    invalidateSharedMemoryAcl();
    const materializedRevoked = rematerializeOutboundPayload(receivedPayloads[0]);
    expect(materializedRevoked.sessionSystemText).toContain('Unwired Plain');
    expect(materializedRevoked.sessionSystemText).not.toContain('Unwired Secret');
  });

  it('Round 4 P0 2: enforces per-target aclEpoch freshness when outer aclEpoch is omitted and invalidates at final gate on epoch bump', async () => {
    const home = makeHome('imcodes-unitb-r4p02-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    const ent1Rec = seedStoreSession('sess-epoch-ent1', {
      runtimeType: 'transport',
      contextNamespace: { scope: 'org_shared', enterpriseId: 'ent-1', projectId: 'p1' },
    });
    const ent2Rec = seedStoreSession('sess-epoch-ent2', {
      runtimeType: 'transport',
      contextNamespace: { scope: 'org_shared', enterpriseId: 'ent-2', projectId: 'p2' },
    });
    const makeRuntime = (auth: string, actorUserId: string) => ({
      getTurnOriginSummary: () => ({ state: 'participant' as const, actorUserId, authority: auth }),
    });
    const ent1Runtime = makeRuntime('part-ent1', 'user-1');
    const ent2Runtime = makeRuntime('part-ent2', 'user-2');

    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'Epoch Plain', source: 'web', skipReport: true });
    setLiveProtectedUserIdentityOverlay({
      content: 'Epoch Plain\n[CloudDoc: D1 | id=cdoc_1] Epoch Secret',
      aclEpoch: 5,
      authorizedSessionNames: new Set(['sess-epoch-ent1', 'sess-epoch-ent2']),
    });

    // 1. Old per-target aclEpoch (4 < overlay watermark 5) with omitted outer aclEpoch MUST be rejected!
    mockBatchAuthFetch(() => ({
      omitOuterAclEpoch: true,
      allowedDocIds: ['cdoc_1'],
      targets: [{
        serverId: 'srv-1',
        sessionName: 'sess-epoch-ent1',
        sessionInstanceId: ent1Rec.sessionInstanceId,
        runtimeEpoch: ent1Rec.runtimeEpoch,
        actorKind: 'participant',
        actorUserId: 'user-1',
        aclEpoch: 4,
        authorized: true,
        allowedDocIds: ['cdoc_1'],
      }],
    }));
    const stalePerTarget = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...ent1Rec, runtime: ent1Runtime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(stalePerTarget.prompt).toContain('Epoch Plain');
    expect(stalePerTarget.prompt).not.toContain('Epoch Secret');
    expect(stalePerTarget.snapshot.confirmedTargetAuthorization).toBeUndefined();

    // 2. Current per-target aclEpoch (5 >= 5) with omitted outer aclEpoch MUST succeed cleanly!
    mockBatchAuthFetch(() => ({
      omitOuterAclEpoch: true,
      allowedDocIds: ['cdoc_1'],
      targets: [{
        serverId: 'srv-1',
        sessionName: 'sess-epoch-ent1',
        sessionInstanceId: ent1Rec.sessionInstanceId,
        runtimeEpoch: ent1Rec.runtimeEpoch,
        actorKind: 'participant',
        actorUserId: 'user-1',
        aclEpoch: 5,
        authorized: true,
        allowedDocIds: ['cdoc_1'],
      }],
    }));
    const currentPerTarget = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...ent1Rec, runtime: ent1Runtime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(currentPerTarget.prompt).toContain('Epoch Secret');
    expect(currentPerTarget.snapshot.confirmedTargetAuthorization?.aclEpoch).toBe(5);

    // 3. Also confirm ent-2 at epoch 5, then advance scoped invalidation watermark for ent-1 ONLY to 6:
    //    ent-1 falls back at final gate while disjoint ent-2 stays valid; subsequent resolve for ent-1 rejects epoch 5.
    mockBatchAuthFetch(() => ({
      omitOuterAclEpoch: true,
      allowedDocIds: ['cdoc_1'],
      targets: [{
        serverId: 'srv-1',
        sessionName: 'sess-epoch-ent2',
        sessionInstanceId: ent2Rec.sessionInstanceId,
        runtimeEpoch: ent2Rec.runtimeEpoch,
        actorKind: 'participant',
        actorUserId: 'user-2',
        aclEpoch: 5,
        authorized: true,
        allowedDocIds: ['cdoc_1'],
      }],
    }));
    const ent2Current = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...ent2Rec, runtime: ent2Runtime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(ent2Current.prompt).toContain('Epoch Secret');

    invalidateSharedMemoryAcl(6, { actorUserId: 'user-1', enterpriseId: 'ent-1' });
    const ent1FinalFallback = enforceCurrentAuthorizationOnPrompt(currentPerTarget, currentPerTarget.snapshot, {
      sessionName: 'sess-epoch-ent1',
      sessionInstanceId: ent1Rec.sessionInstanceId,
      runtimeEpoch: ent1Rec.runtimeEpoch,
      runtime: ent1Runtime,
    });
    expect(ent1FinalFallback).toContain('Epoch Plain');
    expect(ent1FinalFallback).not.toContain('Epoch Secret');

    const ent2Preserved = enforceCurrentAuthorizationOnPrompt(ent2Current, ent2Current.snapshot, {
      sessionName: 'sess-epoch-ent2',
      sessionInstanceId: ent2Rec.sessionInstanceId,
      runtimeEpoch: ent2Rec.runtimeEpoch,
      runtime: ent2Runtime,
    });
    expect(ent2Preserved).toContain('Epoch Secret');

    // Fresh overlay still pinned at epoch 5 for server -> ent-1 STILL rejects epoch 5 because scoped server watermark is 6,
    // while accepting epoch 6!
    setLiveProtectedUserIdentityOverlay({
      content: 'Epoch Plain\n[CloudDoc: D1 | id=cdoc_1] Epoch Secret',
      aclEpoch: 5,
      authorizedSessionNames: new Set(['sess-epoch-ent1']),
    });
    mockBatchAuthFetch(() => ({
      omitOuterAclEpoch: true,
      allowedDocIds: ['cdoc_1'],
      targets: [{
        serverId: 'srv-1',
        sessionName: 'sess-epoch-ent1',
        sessionInstanceId: ent1Rec.sessionInstanceId,
        runtimeEpoch: ent1Rec.runtimeEpoch,
        actorKind: 'participant',
        actorUserId: 'user-1',
        aclEpoch: 5,
        authorized: true,
        allowedDocIds: ['cdoc_1'],
      }],
    }));
    const rejectedAtWatermark = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...ent1Rec, runtime: ent1Runtime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(rejectedAtWatermark.prompt).not.toContain('Epoch Secret');

    mockBatchAuthFetch(() => ({
      omitOuterAclEpoch: true,
      allowedDocIds: ['cdoc_1'],
      targets: [{
        serverId: 'srv-1',
        sessionName: 'sess-epoch-ent1',
        sessionInstanceId: ent1Rec.sessionInstanceId,
        runtimeEpoch: ent1Rec.runtimeEpoch,
        actorKind: 'participant',
        actorUserId: 'user-1',
        aclEpoch: 6,
        authorized: true,
        allowedDocIds: ['cdoc_1'],
      }],
    }));
    const acceptedAtWatermark = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...ent1Rec, runtime: ent1Runtime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(acceptedAtWatermark.prompt).toContain('Epoch Secret');
    expect(acceptedAtWatermark.snapshot.confirmedTargetAuthorization?.aclEpoch).toBe(6);
  });

  it('Round 5 P0 1: empty plain identity with structured protected entries defaults to empty on TransportSessionRuntime and fails closed without live resolver', async () => {
    const home = makeHome('imcodes-unitb-r5p01-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    // Structured entries only (no [CloudDoc: ...] tag inside text!) and NO plain user/project identity -> plainPrompt is undefined!
    const rec = seedStoreSession('sess-struct-only', { runtimeType: 'transport', agentType: 'qoder-sdk', state: 'running' });
    const receivedByRuntime: any[] = [];
    const runtimeProvider = {
      id: 'qoder-sdk',
      connectionMode: 'local-sdk' as const,
      capabilities: {
        streaming: true,
        toolCalling: true,
        approval: false,
        sessionRestore: true,
        multiTurn: true,
        attachments: false,
      },
      createSession: vi.fn(async () => 'psid-struct-only'),
      send: vi.fn(async (_sid: string, payload: unknown) => {
        receivedByRuntime.push(payload);
      }),
      onDelta: vi.fn(() => () => {}),
      onComplete: vi.fn(() => () => {}),
      onError: vi.fn(() => () => {}),
    };
    const runtime = new TransportSessionRuntime(runtimeProvider as never, 'sess-struct-only');
    await runtime.initialize({
      sessionKey: 'sess-struct-only',
      sessionName: 'sess-struct-only',
      projectName: 'p1',
      cwd: home,
    });
    mockBatchAuthFetch(() => ({ allowedDocIds: ['cdoc_struct'], aclEpoch: getSharedMemoryAclEpoch() }));

    await handleSessionIdentityPush({
      scope: 'user',
      content: '',
      contentHash: 'h-empty-plain',
      revision: 1,
      updatedAt: 100,
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: ['sess-struct-only'],
      protectedCloudDocEntries: [
        { docId: 'cdoc_struct', text: 'Structured Secret Without Tag' },
      ],
    });

    const resolved = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...rec, runtime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(resolved.plainPrompt).toBeUndefined();
    expect(resolved.prompt).toContain('Structured Secret Without Tag');

    runtime.setIdentityPrompt({
      prompt: resolved.prompt,
      plainPrompt: resolved.plainPrompt,
      snapshot: resolved.snapshot,
    });
    runtime.send('Run turn with empty plain baseline');
    await vi.waitFor(() => expect(receivedByRuntime).toHaveLength(1));

    // 1. Default serialized payload delivered to adapter MUST NOT contain the structured secret!
    const serializedDefault = JSON.stringify(receivedByRuntime[0]);
    expect(serializedDefault).not.toContain('Structured Secret Without Tag');

    // 2. While authorized, explicit outbound rematerializer yields the structured secret cleanly.
    const materializedAuthorized = rematerializeOutboundPayload(receivedByRuntime[0]);
    expect(materializedAuthorized.sessionSystemText).toContain('Structured Secret Without Tag');

    // 3. After revocation, rematerializer drops back to empty (no secret!).
    invalidateSharedMemoryAcl();
    const materializedRevoked = rematerializeOutboundPayload(receivedByRuntime[0]);
    expect(materializedRevoked.sessionSystemText ?? '').not.toContain('Structured Secret Without Tag');

    // 4. Direct dispatchSharedContextSend WITHOUT resolveIdentityBeforeSend ALSO fails closed to plain (even on rematerializeOutboundPayload)!
    const noResolverPayloads: any[] = [];
    const noResolverAdapter = {
      id: 'qwen',
      connectionMode: 'local-sdk' as const,
      capabilities: { streaming: true, toolCalling: true, approval: false, sessionRestore: false, multiTurn: true, attachments: false },
      send: vi.fn(async (_sid: string, payload: unknown) => {
        noResolverPayloads.push(payload);
      }),
    };
    await dispatchSharedContextSend(noResolverAdapter as never, 'psid-no-resolver', {
      userMessage: 'No live resolver turn',
      identityPrompt: resolved.prompt,
      plainIdentityPrompt: null,
    });
    expect(JSON.stringify(noResolverPayloads[0])).not.toContain('Structured Secret Without Tag');
    expect(rematerializeOutboundPayload(noResolverPayloads[0]).sessionSystemText ?? '').not.toContain('Structured Secret Without Tag');
  });

  it('Round 5 P0 3a: monotonically tracks confirmed per-target server aclEpoch so delayed lower epochs are rejected', async () => {
    const home = makeHome('imcodes-unitb-r5p03a-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    const rec = seedStoreSession('sess-mono', { runtimeType: 'transport' });
    const mockRuntime = {
      getTurnOriginSummary: () => ({ state: 'owner' as const, actorUserId: null, authority: 'owner-mono' }),
    };
    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'Mono Plain', source: 'web', skipReport: true });
    setLiveProtectedUserIdentityOverlay({
      content: 'Mono Plain\n[CloudDoc: D1 | id=cdoc_1] Mono Secret',
      aclEpoch: 5,
      authorizedSessionNames: new Set(['sess-mono']),
    });

    // 1. Server confirms per-target aclEpoch=8 (higher than overlay epoch 5, outer aclEpoch omitted)
    mockBatchAuthFetch(() => ({
      omitOuterAclEpoch: true,
      allowedDocIds: ['cdoc_1'],
      targets: [{
        serverId: 'srv-1',
        sessionName: 'sess-mono',
        sessionInstanceId: rec.sessionInstanceId,
        runtimeEpoch: rec.runtimeEpoch,
        actorKind: 'owner',
        actorUserId: 'owner-1',
        aclEpoch: 8,
        authorized: true,
        allowedDocIds: ['cdoc_1'],
      }],
    }));
    const confirmed8 = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...rec, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(confirmed8.prompt).toContain('Mono Secret');
    expect(confirmed8.snapshot.confirmedTargetAuthorization?.aclEpoch).toBe(8);

    // 2. Later, a delayed online auth response for the SAME target carries aclEpoch=6 (>= overlay 5, < confirmed 8): MUST reject!
    mockBatchAuthFetch(() => ({
      omitOuterAclEpoch: true,
      allowedDocIds: ['cdoc_1'],
      targets: [{
        serverId: 'srv-1',
        sessionName: 'sess-mono',
        sessionInstanceId: rec.sessionInstanceId,
        runtimeEpoch: rec.runtimeEpoch,
        actorKind: 'owner',
        actorUserId: 'owner-1',
        aclEpoch: 6,
        authorized: true,
        allowedDocIds: ['cdoc_1'],
      }],
    }));
    const delayed6 = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...rec, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(delayed6.prompt).toContain('Mono Plain');
    expect(delayed6.prompt).not.toContain('Mono Secret');
    expect(delayed6.snapshot.confirmedTargetAuthorization).toBeUndefined();

    // 3. Re-confirming at aclEpoch=8 still succeeds cleanly!
    mockBatchAuthFetch(() => ({
      omitOuterAclEpoch: true,
      allowedDocIds: ['cdoc_1'],
      targets: [{
        serverId: 'srv-1',
        sessionName: 'sess-mono',
        sessionInstanceId: rec.sessionInstanceId,
        runtimeEpoch: rec.runtimeEpoch,
        actorKind: 'owner',
        actorUserId: 'owner-1',
        aclEpoch: 8,
        authorized: true,
        allowedDocIds: ['cdoc_1'],
      }],
    }));
    const reconfirmed8 = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...rec, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(reconfirmed8.prompt).toContain('Mono Secret');
  });

  it('Round 5 P0 3b: socket reconnects invalidate local snapshots without incrementing server ACL floor so identical-epoch re-confirmation succeeds', async () => {
    const home = makeHome('imcodes-unitb-r5p03b-');
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    const rec = seedStoreSession('sess-reconn', { runtimeType: 'transport' });
    const mockRuntime = {
      getTurnOriginSummary: () => ({ state: 'owner' as const, actorUserId: null, authority: 'owner-reconn' }),
    };
    const sameBody = 'Reconnect Plain\n[CloudDoc: D1 | id=cdoc_1] Reconnect Secret';

    const makeAuthServerResponse = () => ({
      omitOuterAclEpoch: true,
      allowedDocIds: ['cdoc_1'],
      targets: [{
        serverId: 'srv-1',
        sessionName: 'sess-reconn',
        sessionInstanceId: rec.sessionInstanceId,
        runtimeEpoch: rec.runtimeEpoch,
        actorKind: 'owner' as const,
        actorUserId: 'owner-1',
        aclEpoch: 2,
        authorized: true,
        allowedDocIds: ['cdoc_1'],
      }],
    });
    mockBatchAuthFetch(makeAuthServerResponse);

    // 1. Initial push + confirmation at server aclEpoch=2
    await handleSessionIdentityPush({
      scope: 'user',
      content: sameBody,
      contentHash: 'h-reconn',
      revision: 10,
      updatedAt: 1000,
      aclEpoch: 2,
      authorizedSessionNames: ['sess-reconn'],
    });
    const before = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...rec, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(before.prompt).toContain('Reconnect Secret');

    // 2. Simulate 5 socket reconnects (local counter jumps to 5 while server ACL stays at 2!)
    for (let i = 0; i < 5; i += 1) {
      invalidateSharedMemoryAclForReconnect();
    }
    expect(getSharedMemoryAclEpoch()).toBe(5);
    expect(getKnownServerAclEpochWatermark()).toBe(0);

    // Old pre-reconnect proof MUST fail closed immediately!
    const oldProofAfterReconnect = enforceCurrentAuthorizationOnPrompt(before, before.snapshot, {
      sessionName: 'sess-reconn',
      sessionInstanceId: rec.sessionInstanceId,
      runtimeEpoch: rec.runtimeEpoch,
      runtime: mockRuntime,
    });
    expect(oldProofAfterReconnect).toContain('Reconnect Plain');
    expect(oldProofAfterReconnect).not.toContain('Reconnect Secret');

    // 3. Server re-pushes unchanged identity (aclEpoch=2, revision=10, updatedAt=1000) and confirms target at same aclEpoch=2!
    await handleSessionIdentityPush({
      scope: 'user',
      content: sameBody,
      contentHash: 'h-reconn',
      revision: 10,
      updatedAt: 1000,
      aclEpoch: 2,
      authorizedSessionNames: ['sess-reconn'],
    });
    expect(getLiveProtectedUserIdentityOverlay()?.aclEpoch).toBe(2);

    const afterReconnect = await resolveEffectiveIdentityPromptWithSnapshot(
      { ...rec, runtime: mockRuntime },
      { boundServerId: async () => 'srv-1' },
    );
    expect(afterReconnect.prompt).toContain('Reconnect Secret');
    expect(afterReconnect.snapshot.confirmedTargetAuthorization?.aclEpoch).toBe(2);

    // Pre-reconnect snapshot STILL fails even after re-push; new post-reconnect snapshot succeeds!
    const replayOldProof = enforceCurrentAuthorizationOnPrompt(before, before.snapshot, {
      sessionName: 'sess-reconn',
      sessionInstanceId: rec.sessionInstanceId,
      runtimeEpoch: rec.runtimeEpoch,
      runtime: mockRuntime,
    });
    expect(replayOldProof).not.toContain('Reconnect Secret');
    const validNewProof = enforceCurrentAuthorizationOnPrompt(afterReconnect, afterReconnect.snapshot, {
      sessionName: 'sess-reconn',
      sessionInstanceId: rec.sessionInstanceId,
      runtimeEpoch: rec.runtimeEpoch,
      runtime: mockRuntime,
    });
    expect(validNewProof).toContain('Reconnect Secret');
  });
});
