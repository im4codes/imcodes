import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  filterIdentityPromptForSessionAsync,
  filterProtectedOverlayByAuthorizedDocs,
  resetSessionIdentityResolverCacheForTests,
  resolveEffectiveIdentities,
  resolveEffectiveIdentityPrompt,
  setLiveProtectedUserIdentityOverlay,
} from '../../src/daemon/session-identity-resolver.js';
import { handleSessionIdentityPush } from '../../src/daemon/session-identity-server-sync.js';
import { syncSessionIdentities, syncSessionIdentity } from '../../src/daemon/session-identity-sync.js';
import {
  __resetSharedMemoryAclStateForTests,
  getSharedMemoryAclEpoch,
  invalidateSharedMemoryAcl,
} from '../../src/daemon/shared-context-acl-state.js';
import {
  __clearCloudSkillDocsIndexCacheForTests,
  fetchCloudSkillDocsIndex,
} from '../../src/daemon/cloud-docs-mcp-client.js';
import { identityPromptHash } from '../../src/util/identity-prompt-hash.js';
import type { SessionRecord } from '../../src/store/session-store.js';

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

  it('strips protected CloudDocs, indented summaries, and XML blocks across all persist paths while preserving org/personal rules', async () => {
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

    const { stripped, protectedOverlay } = stripProtectedCloudDocsFromUserIdentity(mixedOrgAndPersonal);
    expect(stripped).toContain('<!-- imcodes-org-identity:start -->');
    expect(stripped).toContain('Always follow Acme security rules.');
    expect(stripped).toContain('</enterprise_identity>');
    expect(stripped).toContain('<!-- imcodes-org-identity:end -->');
    expect(stripped).toContain('Personal rule: prefer vitest.');
    expect(stripped).not.toContain('Secret Comp');
    expect(stripped).not.toContain('Confidential salary bands');
    expect(stripped).not.toContain('Public Handbook');
    expect(stripped).not.toContain('Secret architecture spec');
    expect(protectedOverlay).toContain('cdoc_1');
    expect(protectedOverlay).toContain('Confidential salary bands');
    expect(protectedOverlay).toContain('cdoc_3');

    // Direct put & exact put both strip protected CloudDocs on disk
    await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: mixedOrgAndPersonal, source: 'mcp' });
    const afterPut = await getLocalSessionIdentityProfile('user', '');
    expect(afterPut?.content).toBe(stripped);

    await putLocalSessionIdentityProfileExact({
      scope: 'user',
      scopeKey: '',
      content: mixedOrgAndPersonal,
      contentHash: 'raw-hash',
      revision: 2,
      updatedAt: 200,
      source: 'web',
    });
    const afterExact = await getLocalSessionIdentityProfile('user', '');
    expect(afterExact?.content).toBe(stripped);
    expect(afterExact?.contentHash).not.toBe('raw-hash');

    // Startup sanitization strips legacy SQLite USER rows containing protected CloudDocs
    resetIdentityStoreCacheForTests();
    const db = new DatabaseSync(localSessionIdentityDbPath());
    db.prepare(`DELETE FROM session_identity_meta WHERE key = 'protected_clouddocs_sanitized_v1'`).run();
    db.prepare(`UPDATE session_identity_profiles SET content = ?, content_hash = 'legacy-hash' WHERE scope = 'user' AND scope_key = ''`).run(
      'Static Legacy\n[CloudDoc: Legacy Secret | id=cdoc_legacy]\n  Legacy secret summary',
    );
    db.close();

    const sanitizedOnReopen = await getLocalSessionIdentityProfile('user', '');
    expect(sanitizedOnReopen?.content).toBe('Static Legacy');
    expect(sanitizedOnReopen?.content).not.toContain('Legacy Secret');
    expect(sanitizedOnReopen?.content).not.toContain('Legacy secret summary');

    // Legacy JSON migration also strips protected CloudDocs
    const legacyHome = makeHome('imcodes-unitb-legacy-');
    vi.stubEnv('IMCODES_HOME', legacyHome);
    resetIdentityStoreCacheForTests();
    writeFileSync(localSessionIdentityStorePath(), JSON.stringify({
      version: 1,
      profiles: {
        'user:': {
          scope: 'user',
          scopeKey: '',
          content: 'JSON Static\n[CloudDoc: JSON Secret | id=cdoc_json] Hidden',
          contentHash: 'json-h',
          revision: 1,
          updatedAt: 1,
          source: 'web',
        },
      },
    }));
    const migrated = await getLocalSessionIdentityProfile('user', '');
    expect(migrated?.content).toBe('JSON Static');
    expect(migrated?.content).not.toContain('JSON Secret');
  });

  it('multi-line summary filtering drops revoked doc summaries and empty headings', () => {
    const overlay = [
      '## Protected Cloud Docs',
      'Read via cloud_docs:',
      '- [CloudDoc: Allowed | id=cdoc_ok]',
      '  Allowed summary line',
      '- [CloudDoc: Revoked | id=cdoc_revoked]',
      '  Revoked secret summary line',
      '<imcodes-cloud-doc-context docId="cdoc_xml_revoked">Hidden XML</imcodes-cloud-doc-context>',
      '<imcodes-cloud-doc-context docId="cdoc_xml_ok">Allowed XML</imcodes-cloud-doc-context>',
    ].join('\n');

    const onlyOk = filterProtectedOverlayByAuthorizedDocs(overlay, new Set(['cdoc_ok', 'cdoc_xml_ok']));
    expect(onlyOk).toContain('Allowed');
    expect(onlyOk).toContain('Allowed summary line');
    expect(onlyOk).toContain('Allowed XML');
    expect(onlyOk).not.toContain('Revoked');
    expect(onlyOk).not.toContain('Revoked secret summary line');
    expect(onlyOk).not.toContain('Hidden XML');

    const noneOk = filterProtectedOverlayByAuthorizedDocs(overlay, new Set());
    expect(noneOk).toBe('');
  });

  it('counterexample (version skew + stale authorizedSessionNames + delayed push + scoped ACL invalidation)', async () => {
    const home = makeHome();
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();

    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    let serverAllowedDocs = ['cdoc_1'];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      docs: serverAllowedDocs.map((id) => ({ id, title: `Doc ${id}`, folderId: null, updatedAt: 1 })),
      foldedFolders: [],
      totalMatched: serverAllowedDocs.length,
      truncated: false,
    }), { status: 200 })) as unknown as typeof fetch);

    // Version skew: server push WITHOUT authorizedSessionNames -> keeps safe behaviour (NO protected content)
    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Static base\n[CloudDoc: Doc 1 | id=cdoc_1] Protected body',
      contentHash: 'h-skew',
      revision: 1,
      updatedAt: Date.now(),
    });
    const skewResolved = await resolveEffectiveIdentities([{ name: 'sess-1' }], {
      boundServerId: async () => 'srv-1',
    });
    expect(skewResolved.get('sess-1')?.prompt).toContain('Static base');
    expect(skewResolved.get('sess-1')?.prompt).not.toContain('Protected body');

    // With authorizedSessionNames=['sess-1'], unauthorized 'sess-2' still gets NO protected content
    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Static base\n[CloudDoc: Doc 1 | id=cdoc_1] Protected body',
      contentHash: 'h-auth',
      revision: 2,
      updatedAt: Date.now(),
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: ['sess-1'],
    });
    const both = await resolveEffectiveIdentities([{ name: 'sess-1' }, { name: 'sess-2' }], {
      boundServerId: async () => 'srv-1',
    });
    expect(both.get('sess-1')?.prompt).toContain('Protected body');
    expect(both.get('sess-2')?.prompt).not.toContain('Protected body');

    // Stale authorizedSessionNames: server revoked cdoc_1 BEFORE new push updated authorizedSessionNames
    serverAllowedDocs = [];
    const afterServerDocRevoke = await resolveEffectiveIdentities([{ name: 'sess-1' }], {
      boundServerId: async () => 'srv-1',
    });
    expect(afterServerDocRevoke.get('sess-1')?.prompt).toContain('Static base');
    expect(afterServerDocRevoke.get('sess-1')?.prompt).not.toContain('Protected body');

    // Scoped ACL invalidation (global currentAclEpoch stays 0!) still clears live overlay and rejects delayed push without newer epoch
    serverAllowedDocs = ['cdoc_1'];
    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Static base\n[CloudDoc: Doc 1 | id=cdoc_1] Protected body',
      contentHash: 'h-scoped',
      revision: 3,
      updatedAt: Date.now(),
      aclEpoch: 0,
      authorizedSessionNames: ['sess-1'],
    });
    invalidateSharedMemoryAcl(undefined, { actorUserId: 'user-a', scope: 'project_shared', enterpriseId: 'ent-1' });
    const afterScopedInvalidation = await resolveEffectiveIdentities([{ name: 'sess-1' }], {
      boundServerId: async () => 'srv-1',
    });
    expect(afterScopedInvalidation.get('sess-1')?.prompt).not.toContain('Protected body');

    // Delayed push arriving WITHOUT aclEpoch after invalidation is ignored as stale
    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Static base\n[CloudDoc: Doc 1 | id=cdoc_1] Protected body',
      contentHash: 'h-delayed',
      revision: 4,
      updatedAt: Date.now(),
      authorizedSessionNames: ['sess-1'],
    });
    const afterDelayedPush = await resolveEffectiveIdentities([{ name: 'sess-1' }], {
      boundServerId: async () => 'srv-1',
    });
    expect(afterDelayedPush.get('sess-1')?.prompt).not.toContain('Protected body');
  });

  it('counterexample (b) & (d): bypasses warmed 60s CloudDocs cache and fails closed offline / on restart while preserving personal identity', async () => {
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
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (!online) throw new Error('ECONNREFUSED');
      return new Response(JSON.stringify({
        docs: docAllowed ? [{ id: 'cdoc_warm', title: 'Warm Doc', folderId: null, updatedAt: 1 }] : [],
        foldedFolders: [],
        totalMatched: docAllowed ? 1 : 0,
        truncated: false,
      }), { status: 200 });
    }) as unknown as typeof fetch);

    // Warm 60s CloudDocs skill index cache
    const warmed = await fetchCloudSkillDocsIndex({ serverUrl: 'https://cloud.example.test', serverId: 'srv-1', token: 'srv-tok' });
    expect(warmed?.docs.map((d) => d.id)).toEqual(['cdoc_warm']);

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

    // Revoke on server without clearing 60s cache -> resolver must NOT reuse stale 60s cache
    docAllowed = false;
    const resolvedRevoked = await resolveEffectiveIdentityPrompt({ name: 'sess-1', projectName: 'proj' }, {
      boundServerId: async () => 'srv-1',
    });
    expect(resolvedRevoked).toContain('Personal Base');
    expect(resolvedRevoked).toContain('Project rule');
    expect(resolvedRevoked).not.toContain('Warm Secret');

    // Offline with active overlay -> fail closed for protected content, personal + project remain usable
    docAllowed = true;
    online = false;
    const resolvedOffline = await resolveEffectiveIdentityPrompt({ name: 'sess-1', projectName: 'proj' }, {
      boundServerId: async () => 'srv-1',
    });
    expect(resolvedOffline).toContain('Personal Base');
    expect(resolvedOffline).toContain('Project rule');
    expect(resolvedOffline).not.toContain('Warm Secret');

    // Simulated daemon restart (reset RAM overlay + SQLite handle) offline -> only non-protected content injected
    resetIdentityStoreCacheForTests();
    resetSessionIdentityResolverCacheForTests();
    const afterRestartOffline = await resolveEffectiveIdentityPrompt({ name: 'sess-1', projectName: 'proj' }, {
      boundServerId: async () => 'srv-1',
    });
    expect(afterRestartOffline).toContain('Personal Base');
    expect(afterRestartOffline).toContain('Project rule');
    expect(afterRestartOffline).not.toContain('Warm Secret');
  });

  it('counterexample (a): revocation between resolve and apply drops protected content in syncSessionIdentities & syncSessionIdentity', async () => {
    const home = makeHome();
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();

    await handleSessionIdentityPush({
      scope: 'user',
      content: 'Static Rule\n[CloudDoc: Doc 1 | id=cdoc_1] Secret Sync Body',
      contentHash: 'h-sync-race',
      revision: 1,
      updatedAt: Date.now(),
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: ['sess-a', 'sess-b'],
    });

    const sessions = [
      makeSessionRecord('sess-a'),
      makeSessionRecord('sess-b'),
    ];
    const appliedPrompts: Array<{ name: string; prompt: string | undefined }> = [];

    // Revoke mid-apply loop (after sess-a applies, BEFORE sess-b applies) -> sess-b MUST NOT receive Secret Sync Body!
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

    // Single-session syncSessionIdentity also drops protected content if invalidated right before apply
    setLiveProtectedUserIdentityOverlay({
      content: '[CloudDoc: Doc 1 | id=cdoc_1] Secret Single Body',
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: new Set(['sess-c']),
    });
    const singleSess = makeSessionRecord('sess-c');
    const singleApplied: Array<string | undefined> = [];
    // If revocation occurs during fetchAuthorizedCloudDocIds, syncSessionIdentity re-resolves/strips and never passes Secret Single Body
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

  it('counterexample (e): process subsession start re-checks authorization after postLaunch and drops revoked protected CloudDocs before sendKeys', async () => {
    vi.resetModules();
    const sentKeys: Array<{ session: string; text: string }> = [];
    const upserted: SessionRecord[] = [];
    const subHome = makeHome('imcodes-unitb-sub-');

    vi.doMock('../../src/agent/tmux.js', () => ({
      newSession: vi.fn(async () => {}),
      killSession: vi.fn(async () => {}),
      sessionExists: vi.fn(async () => false),
      getPaneId: vi.fn(async () => '%1'),
      sendKeys: vi.fn(async (session: string, text: string) => {
        sentKeys.push({ session, text });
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
          // Simulate ACL revocation happening while postLaunch is dismissing startup prompts!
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
      expect(sentKeys).toHaveLength(1);
    });
    expect(sentKeys[0]?.text).toContain('Sub Base Rule');
    expect(sentKeys[0]?.text).not.toContain('Top secret');
    expect(sentKeys[0]?.text).not.toContain('cdoc_sub');
    expect(upserted[0]?.appliedIdentityHash).toBe(identityPromptHash('Sub Base Rule'));
  });

  it('boundary check: production-shaped CloudDocs index (1000 docs, 200 overlay lines, 50 sessions) coalesces live fetch and completes quickly', async () => {
    const home = makeHome();
    vi.stubEnv('IMCODES_HOME', home);
    resetIdentityStoreCacheForTests();

    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));

    const docs = Array.from({ length: 1000 }, (_, i) => ({
      id: `cdoc_${i}`,
      title: `Policy Doc ${i}`,
      folderId: null,
      updatedAt: i + 1,
    }));
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      docs: docs.filter((_, i) => i % 2 === 0),
      foldedFolders: [],
      totalMatched: 500,
      truncated: false,
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    const overlayLines = [
      'Static Org Policy',
      '## Protected Cloud Docs',
      ...Array.from({ length: 200 }, (_, i) => `- [CloudDoc: Policy Doc ${i} | id=cdoc_${i}]\n  Summary for doc ${i}`),
    ].join('\n');
    const sessions = Array.from({ length: 50 }, (_, i) => ({ name: `sess-${i}` }));

    await handleSessionIdentityPush({
      scope: 'user',
      content: overlayLines,
      contentHash: 'h-prod',
      revision: 1,
      updatedAt: Date.now(),
      aclEpoch: getSharedMemoryAclEpoch(),
      authorizedSessionNames: sessions.map((s) => s.name),
    });

    const t0 = performance.now();
    const resolved = await resolveEffectiveIdentities(sessions, {
      boundServerId: async () => 'srv-1',
    });
    const elapsedMs = performance.now() - t0;

    // Coalesced to 1 live HTTP skill-index call for all 50 sessions in one pass
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resolved.get('sess-0')?.prompt).toContain('Policy Doc 0');
    expect(resolved.get('sess-0')?.prompt).not.toContain('Policy Doc 1]');
    expect(resolved.get('sess-0')?.prompt).not.toContain('Summary for doc 1\n');
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it('counterexample (e/f): main transport launch & applyEffectiveSessionIdentity drop protected CloudDocs if ACL revokes during runtime.initialize', async () => {
    vi.resetModules();
    const home = makeHome('imcodes-unitb-transport-');
    vi.stubEnv('IMCODES_HOME', home);
    writeFileSync(join(home, 'server.json'), JSON.stringify({
      workerUrl: 'https://cloud.example.test',
      serverId: 'srv-1',
      token: 'srv-tok',
    }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      docs: [{ id: 'cdoc_tx', title: 'Transport Doc', folderId: null, updatedAt: 1 }],
      foldedFolders: [],
      totalMatched: 1,
      truncated: false,
    }), { status: 200 })) as unknown as typeof fetch);

    const store = new Map<string, SessionRecord>();
    let runtimeIdentityPrompt: string | undefined;
    const setIdentityPromptMock = vi.fn((p: string | undefined) => {
      runtimeIdentityPrompt = p;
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
    vi.doMock('../../src/agent/provider-registry.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../src/agent/provider-registry.js')>();
      return {
        ...actual,
        getProvider: vi.fn(() => ({ id: 'codex-sdk', connectionMode: 'local-sdk', capabilities: {} })),
        connectProvider: vi.fn(async () => {}),
        registerProviderRoute: vi.fn(),
        unregisterProviderRoute: vi.fn(),
      };
    });
    vi.doMock('../../src/agent/transport-session-runtime.js', () => ({
      TransportSessionRuntime: vi.fn().mockImplementation(() => {
        const base: Record<string, unknown> = {
          providerSessionId: 'psid-1',
          initialize: vi.fn(async (cfg: { identityPrompt?: string }) => {
            runtimeIdentityPrompt = cfg.identityPrompt;
            // Revoke ACL mid-initialize -> post-initialize re-check must strip protected CloudDocs!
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
    }));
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

    // Also test applyEffectiveSessionIdentity snapshot guard directly
    const snap = snapInMod();
    const aclMod = await import('../../src/daemon/shared-context-acl-state.js');
    aclMod.invalidateSharedMemoryAcl();
    applyEffectiveSessionIdentity(
      'deck_tx_brain',
      'Transport Static\n[CloudDoc: Transport Doc | id=cdoc_tx] Transport Secret',
      { refresh: true, authorizationSnapshot: snap },
    );
    expect(runtimeIdentityPrompt).toBe('Transport Static');
    expect(store.get('deck_tx_brain')?.appliedIdentityHash).toBe(identityPromptHash('Transport Static'));
  });

  it('snapshot helper enforces pre-apply drop when invalidated between capture and enforce', () => {
    const snap = captureIdentityAuthorizationSnapshot();
    expect(snap.aclEpoch).toBe(getSharedMemoryAclEpoch());
    invalidateSharedMemoryAcl();
    expect(snap.aclEpoch).not.toBe(getSharedMemoryAclEpoch());
    // Also verify filterIdentityPromptForSessionAsync drops protected content when offline
    return expect(filterIdentityPromptForSessionAsync('Base\n[CloudDoc: X | id=c1]', { name: 's1' }))
      .resolves.toBe('Base');
  });
});
