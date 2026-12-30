import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import {
  PREFERENCE_INGEST_OBSERVATION_CLASS,
  PREFERENCE_INGEST_OBSERVATION_STATE,
  PREFERENCE_INGEST_ORIGIN,
  PREFERENCE_INGEST_SCOPE,
} from '../../shared/preference-ingest.js';
import {
  PROJECT_PREFERENCES_BLOCK_END,
  PROJECT_PREFERENCES_BLOCK_START,
  extractProjectPreferencesBlock,
  syntheticIdentityPreferenceId,
} from '../../shared/preference-identity-sync.js';
import {
  SESSION_IDENTITY_SCOPES,
  sessionIdentityLocalProjectOverrideKey,
  type SessionIdentityProfile,
  type SessionIdentityScope,
} from '../../shared/session-identity.js';
import type { ContextNamespaceRow, ContextObservationRow } from '../../src/store/context-store.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import {
  LEGACY_PREFERENCES_MIGRATED_META_KEY,
  appendPreferenceToProjectIdentity,
  deleteProjectIdentityPreferenceForManagement,
  listProjectIdentityPreferencesForManagement,
  migrateLegacyPreferencesToProjectIdentitiesOnce,
  resetLegacyPreferenceMigrationStateForTests,
  resolveLegacyPreferenceProjectKey,
  updateProjectIdentityPreferenceForManagement,
  type PreferenceIdentityBridgeDeps,
} from '../../src/daemon/preference-identity-bridge.js';
import { resetIdentityStoreCacheForTests } from '../../src/daemon/session-identity-local-store.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';

const tempDirs: string[] = [];
const prevImcodesHome = process.env.IMCODES_HOME;
const prevIdentitiesDb = process.env.IMCODES_SESSION_IDENTITIES_DB_PATH;

afterEach(() => {
  resetLegacyPreferenceMigrationStateForTests();
  resetIdentityStoreCacheForTests();
  if (prevImcodesHome === undefined) delete process.env.IMCODES_HOME;
  else process.env.IMCODES_HOME = prevImcodesHome;
  if (prevIdentitiesDb === undefined) delete process.env.IMCODES_SESSION_IDENTITIES_DB_PATH;
  else process.env.IMCODES_SESSION_IDENTITIES_DB_PATH = prevIdentitiesDb;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const PROJ_A = 'github.com/acme/alpha';
const PROJ_B = 'github.com/acme/beta';
const PROJ_CD = 'github.com/im4codes/imcodes';

function makeProfile(scope: SessionIdentityScope, scopeKey: string, content: string, revision = 1): SessionIdentityProfile {
  return {
    scope,
    scopeKey,
    content,
    contentHash: createHash('sha256').update(content, 'utf8').digest('hex'),
    revision,
    updatedAt: 1000 + revision,
    source: 'local',
  };
}

function makeNs(id: string, projectId?: string): ContextNamespaceRow {
  return {
    id,
    scope: PREFERENCE_INGEST_SCOPE,
    userId: 'u1',
    projectId: projectId ?? undefined,
    name: 'preferences',
    createdAt: 1,
    updatedAt: 1,
  } as ContextNamespaceRow;
}

function makeObs(
  id: string,
  text: string,
  opts: {
    projectId?: string;
    sourceProjectName?: string;
    sourceSessionName?: string;
    namespaceId?: string;
    updatedAt?: number;
    ownerUserId?: string;
    state?: ContextObservationRow['state'];
  } = {},
): ContextObservationRow {
  const owner = opts.ownerUserId ?? 'u1';
  return {
    id,
    namespaceId: opts.namespaceId ?? 'ns_legacy',
    scope: PREFERENCE_INGEST_SCOPE,
    class: PREFERENCE_INGEST_OBSERVATION_CLASS,
    origin: PREFERENCE_INGEST_ORIGIN,
    fingerprint: `fp_${id}`,
    textHash: `th_${id}`,
    sourceEventIds: [],
    state: opts.state ?? PREFERENCE_INGEST_OBSERVATION_STATE,
    createdAt: opts.updatedAt ?? 1,
    updatedAt: opts.updatedAt ?? 1,
    content: {
      text,
      ownerUserId: owner,
      createdByUserId: owner,
      updatedByUserId: owner,
      ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
      ...(opts.sourceProjectName !== undefined ? { sourceProjectName: opts.sourceProjectName } : {}),
      ...(opts.sourceSessionName !== undefined ? { sourceSessionName: opts.sourceSessionName } : {}),
    },
  } as ContextObservationRow;
}

function createIdentityHarness(initial: Record<string, string> = {}, initialUser = '# Global User Rules') {
  const store = new Map<string, SessionIdentityProfile>();
  const meta = new Map<string, string>();
  const conflictsRemaining = new Map<string, number>();
  const failScopes = new Set<string>();
  const userProfile = makeProfile(SESSION_IDENTITY_SCOPES.USER, 'global', initialUser, 1);
  store.set(`${SESSION_IDENTITY_SCOPES.USER}:global`, userProfile);

  for (const [k, content] of Object.entries(initial)) {
    store.set(`${SESSION_IDENTITY_SCOPES.PROJECT}:${k}`, makeProfile(SESSION_IDENTITY_SCOPES.PROJECT, k, content, 1));
  }

  const deps: PreferenceIdentityBridgeDeps = {
    identityGet: async (scope, scopeKey) => ({
      status: 'ok',
      profile: store.get(`${scope}:${scopeKey}`) ?? null,
    }),
    identitySet: async (input) => {
      const fullKey = `${input.scope}:${input.scopeKey}`;
      if (failScopes.has(input.scopeKey)) {
        return {
          status: 'error',
          reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
          message: `simulated write failure for ${input.scopeKey}`,
        };
      }
      const left = conflictsRemaining.get(input.scopeKey) ?? 0;
      if (left > 0) {
        conflictsRemaining.set(input.scopeKey, left - 1);
        const cur = store.get(fullKey);
        const bumped = makeProfile(
          input.scope,
          input.scopeKey,
          cur?.content ? `${cur.content}\n- Concurrent manual rule ${left}` : `- Concurrent manual rule ${left}`,
          (cur?.revision ?? 0) + 1,
        );
        store.set(fullKey, bumped);
        return {
          status: 'error',
          reason: MCP_ERROR_REASONS.REVISION_CONFLICT,
          message: 'revision conflict',
        };
      }
      const cur = store.get(fullKey);
      if (!input.content.trim()) {
        return {
          status: 'error',
          reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
          message: 'content must be non-empty',
        };
      }
      const next = makeProfile(input.scope, input.scopeKey, input.content, (cur?.revision ?? 0) + 1);
      store.set(fullKey, next);
      return { status: 'ok', profile: next };
    },
    identityClear: async (scope, scopeKey) => {
      const fullKey = `${scope}:${scopeKey}`;
      const existed = store.delete(fullKey);
      return { status: 'ok', deleted: existed };
    },
    getMeta: async (key) => meta.get(key) ?? null,
    setMeta: async (key, value) => { meta.set(key, value); },
    refreshProjectIdentities: async () => {},
  };

  return {
    deps,
    meta,
    getProfile: (scopeKey: string) => store.get(`${SESSION_IDENTITY_SCOPES.PROJECT}:${scopeKey}`) ?? null,
    getUserProfile: () => store.get(`${SESSION_IDENTITY_SCOPES.USER}:global`) ?? null,
    injectConflicts: (scopeKey: string, count: number) => conflictsRemaining.set(scopeKey, count),
    failScope: (scopeKey: string) => failScopes.add(scopeKey),
    clearFailScope: (scopeKey: string) => failScopes.delete(scopeKey),
  };
}

describe('daemon/preference-identity-bridge (thin project-identity wrapper + one-time migration)', () => {
  it('appends/deduplicates/merges directly into project identity, preserves manual content & topology, and never touches user identity', async () => {
    const manualA = [
      '# Alpha Project',
      '',
      '<!-- IMCODES_COLLAB_TOPOLOGY_START -->',
      '- node-1 | brain: deck_alpha_brain',
      '<!-- IMCODES_COLLAB_TOPOLOGY_END -->',
    ].join('\n');
    const harness = createIdentityHarness({ [PROJ_A]: manualA });

    for (let i = 1; i <= 20; i++) {
      const res = await appendPreferenceToProjectIdentity({
        projectKey: PROJ_A,
        text: `Alpha rule ${i}`,
        deps: harness.deps,
      });
      expect(res.status).toBe('ok');
    }

    const oldBuild = await appendPreferenceToProjectIdentity({
      projectKey: PROJ_A,
      text: '构建命令：npm run old',
      deps: harness.deps,
    });
    expect(oldBuild).toMatchObject({ status: 'ok', scope: SESSION_IDENTITY_SCOPES.PROJECT, action: 'added' });

    const newBuild = await appendPreferenceToProjectIdentity({
      projectKey: PROJ_A,
      text: '构建命令：npm run build',
      deps: harness.deps,
    });
    expect(newBuild).toMatchObject({ status: 'ok', action: 'merged', deduplicated: true });

    const dup = await appendPreferenceToProjectIdentity({
      projectKey: PROJ_A,
      text: 'Alpha rule 3',
      deps: harness.deps,
    });
    expect(dup).toMatchObject({ status: 'ok', action: 'unchanged', deduplicated: true });

    const parsed = extractProjectPreferencesBlock(harness.getProfile(PROJ_A)!.content);
    expect(parsed.manualContent).toBe(manualA);
    expect(parsed.items).toHaveLength(21);
    expect(parsed.items).toContain('构建命令：npm run build');
    expect(parsed.items).not.toContain('构建命令：npm run old');
    expect(harness.getProfile(PROJ_B)).toBeNull();
    expect(harness.getUserProfile()!.content).toBe('# Global User Rules');

    // Missing projectKey returns validation error pointing to user identity for global rules
    const noProject = await appendPreferenceToProjectIdentity({
      projectKey: '',
      text: 'Orphan pref',
      deps: harness.deps,
    });
    expect(noProject.status).toBe('error');
    if (noProject.status === 'error') {
      expect(noProject.message).toContain('session_identity_set');
    }
  });

  it('downgrades canonical project writes to localOverride on confirmed shared hosts', async () => {
    const harness = createIdentityHarness({ [PROJ_A]: '# Owner Synced Alpha' });
    const res = await appendPreferenceToProjectIdentity({
      projectKey: PROJ_A,
      text: 'Guest local pref',
      serverId: 'srv_shared_1',
      isSharedHost: true,
      deps: harness.deps,
    });
    expect(res).toMatchObject({ status: 'ok', localOverride: true, scope: SESSION_IDENTITY_SCOPES.PROJECT });
    const overrideKey = sessionIdentityLocalProjectOverrideKey('srv_shared_1', PROJ_A);
    expect(extractProjectPreferencesBlock(harness.getProfile(overrideKey)!.content).items).toEqual(['Guest local pref']);
    expect(harness.getProfile(PROJ_A)!.content).toBe('# Owner Synced Alpha');
  });

  it('migrates legacy multi-project SQLite rows once with dedup, newest-wins, orphan isolation, archiving, idempotency, and partial-failure retry', async () => {
    const sessions = [
      {
        name: 'deck_cd_brain',
        projectName: 'cd',
        contextNamespace: { scope: 'personal', userId: 'u1', projectId: PROJ_CD },
      },
      {
        name: 'deck_video_studio_brain',
        projectName: 'video_studio',
      },
    ] as SessionRecord[];
    const namespaces = [
      makeNs('ns_explicit', PROJ_A),
      makeNs('ns_legacy', undefined),
    ];
    const rows: ContextObservationRow[] = [
      makeObs('cd_old', '构建命令：npm run dev-old', { sourceProjectName: 'cd', sourceSessionName: 'deck_cd_brain', updatedAt: 100 }),
      makeObs('cd_new', '构建命令：npm run build', { sourceProjectName: 'cd', sourceSessionName: 'deck_cd_brain', updatedAt: 200 }),
      makeObs('cd_dup', '构建命令：npm run build', { sourceProjectName: 'cd', updatedAt: 250 }),
      makeObs('vs_1', '横屏比例：16:9', { sourceProjectName: 'video_studio', sourceSessionName: 'deck_video_studio_brain', updatedAt: 150 }),
      makeObs('aip_1', '默认语言：中文', { sourceProjectName: 'aip', updatedAt: 180 }),
      makeObs('explicit_1', 'Alpha explicit pref', { namespaceId: 'ns_explicit', updatedAt: 190 }),
      makeObs('orphan_1', 'ORPHAN MUST NOT LEAK', { updatedAt: 300 }),
    ];

    expect(resolveLegacyPreferenceProjectKey(rows[0]!, new Map(namespaces.map((n) => [n.id, n])), sessions)).toBe(PROJ_CD);
    expect(resolveLegacyPreferenceProjectKey(rows[4]!, new Map(namespaces.map((n) => [n.id, n])), sessions)).toBe('aip');
    expect(resolveLegacyPreferenceProjectKey(rows[6]!, new Map(namespaces.map((n) => [n.id, n])), sessions)).toBeUndefined();

    const harness = createIdentityHarness({
      [PROJ_CD]: '# CD Manual\n\n<!-- IMCODES_COLLAB_TOPOLOGY_START -->\n- peer-1\n<!-- IMCODES_COLLAB_TOPOLOGY_END -->',
    });
    harness.failScope('aip');
    const archivedIds = new Set<string>();
    const activeRows = () => rows.filter((r) => !archivedIds.has(r.id));

    const first = await migrateLegacyPreferencesToProjectIdentitiesOnce({
      isSharedHost: false,
      deps: {
        ...harness.deps,
        listObservations: async () => activeRows(),
        listNamespaces: async () => namespaces,
        listSessions: () => sessions,
        archiveObservation: async (obs) => {
          archivedIds.add(obs.id);
          return true;
        },
      },
    });
    expect(first.status).toBe('partial_failure');
    expect(first.failedProjects).toEqual(['aip']);
    expect(first.orphanRows).toBe(1);
    expect(harness.meta.get(LEGACY_PREFERENCES_MIGRATED_META_KEY)).toBeUndefined();
    expect(archivedIds.has('aip_1')).toBe(false);
    expect(archivedIds.has('orphan_1')).toBe(false);
    expect(archivedIds.has('cd_old')).toBe(true);
    expect(archivedIds.has('cd_new')).toBe(true);
    expect(archivedIds.has('vs_1')).toBe(true);

    const cdParsed = extractProjectPreferencesBlock(harness.getProfile(PROJ_CD)!.content);
    expect(cdParsed.manualContent).toContain('# CD Manual');
    expect(cdParsed.manualContent).toContain('IMCODES_COLLAB_TOPOLOGY_START');
    expect(cdParsed.items).toEqual(['构建命令：npm run build']);
    expect(extractProjectPreferencesBlock(harness.getProfile('video_studio')!.content).items).toEqual(['横屏比例：16:9']);
    expect(extractProjectPreferencesBlock(harness.getProfile(PROJ_A)!.content).items).toEqual(['Alpha explicit pref']);
    expect(harness.getUserProfile()!.content).toBe('# Global User Rules');

    // Retry succeeds and marks migration complete
    harness.clearFailScope('aip');
    const second = await migrateLegacyPreferencesToProjectIdentitiesOnce({
      isSharedHost: false,
      deps: {
        ...harness.deps,
        listObservations: async () => activeRows(),
        listNamespaces: async () => namespaces,
        listSessions: () => sessions,
        archiveObservation: async (obs) => {
          archivedIds.add(obs.id);
          return true;
        },
      },
    });
    expect(second.status).toBe('migrated');
    expect(second.migratedProjects).toBe(1);
    expect(second.archivedRows).toBe(1);
    expect(harness.meta.get(LEGACY_PREFERENCES_MIGRATED_META_KEY)).toBe('1');
    expect(extractProjectPreferencesBlock(harness.getProfile('aip')!.content).items).toEqual(['默认语言：中文']);

    // Third run is O(1) already_migrated
    const listObsSpy = vi.fn(async () => activeRows());
    const third = await migrateLegacyPreferencesToProjectIdentitiesOnce({
      isSharedHost: false,
      deps: { ...harness.deps, listObservations: listObsSpy },
    });
    expect(third.status).toBe('already_migrated');
    expect(listObsSpy).not.toHaveBeenCalled();
  });

  it('retries CAS revision conflicts cleanly and preserves concurrent edits', async () => {
    const harness = createIdentityHarness({ [PROJ_A]: '# Alpha Header' });
    harness.injectConflicts(PROJ_A, 2);
    const [r1, r2] = await Promise.all([
      appendPreferenceToProjectIdentity({ projectKey: PROJ_A, text: 'Pref One', deps: harness.deps }),
      appendPreferenceToProjectIdentity({ projectKey: PROJ_A, text: 'Pref Two', deps: harness.deps }),
    ]);
    expect(r1.status).toBe('ok');
    expect(r2.status).toBe('ok');
    const content = harness.getProfile(PROJ_A)!.content;
    expect(content).toContain('- Concurrent manual rule');
    expect(extractProjectPreferencesBlock(content).items).toEqual(['Pref One', 'Pref Two']);
  });

  it('supports direct Web management CRUD on project identity block without SQLite rows', async () => {
    const synced = [
      PROJECT_PREFERENCES_BLOCK_START,
      '- From remote machine',
      PROJECT_PREFERENCES_BLOCK_END,
    ].join('\n');
    const harness = createIdentityHarness({ [PROJ_A]: synced });

    const listed = await listProjectIdentityPreferencesForManagement({
      userId: 'u1',
      projectKey: PROJ_A,
      deps: harness.deps,
    });
    expect(listed.records).toHaveLength(1);
    const rec = listed.records[0]!;
    expect(rec.id).toBe(syntheticIdentityPreferenceId(PROJ_A, 'From remote machine'));
    expect(rec.source).toBe('project_identity');

    // Cross-project mutation blocked
    expect(await deleteProjectIdentityPreferenceForManagement({
      id: rec.id,
      projectKey: PROJ_B,
      deps: harness.deps,
    })).toEqual({ status: 'not_found' });

    // Legacy client without projectKey safely returns empty list
    expect((await listProjectIdentityPreferencesForManagement({
      userId: 'u1',
      projectKey: '',
      deps: harness.deps,
    })).records).toEqual([]);

    const upd = await updateProjectIdentityPreferenceForManagement({
      id: rec.id,
      text: 'From remote machine v2',
      projectKey: PROJ_A,
      deps: harness.deps,
    });
    expect(upd.status).toBe('ok');
    expect(extractProjectPreferencesBlock(harness.getProfile(PROJ_A)!.content).items).toEqual(['From remote machine v2']);

    const del = await deleteProjectIdentityPreferenceForManagement({
      id: syntheticIdentityPreferenceId(PROJ_A, 'From remote machine v2'),
      projectKey: PROJ_A,
      deps: harness.deps,
    });
    expect(del).toMatchObject({ status: 'ok', deleted: true });
    expect(harness.getProfile(PROJ_A)).toBeNull();
  });

  it('wires save_preference MCP directly into isolated project identity with zero legacy SQLite writes and blocks participant turns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-pref-mcp-'));
    tempDirs.push(dir);
    process.env.IMCODES_HOME = dir;
    process.env.IMCODES_SESSION_IDENTITIES_DB_PATH = join(dir, 'identities.sqlite');
    resetIdentityStoreCacheForTests();

    const legacySavePrefMock = vi.fn(async () => ({
      status: 'ok' as const,
      observationId: 'should_never_be_called',
      fingerprint: 'fp_never',
      state: 'active' as const,
    }));
    const applyEffectiveIdentity = vi.fn(async () => ({ applied: true, runtimeType: 'transport' as const }));

    const handlers = createMemoryMcpToolHandlers(
      {
        sessionName: 'deck_alpha_brain',
        projectName: 'alpha',
        serverId: 'srv_1',
        userId: 'u_owner',
        namespace: { scope: 'personal', userId: 'u_owner', projectId: PROJ_A },
        isParticipantTurn: false,
      } as any,
      {
        savePreference: legacySavePrefMock,
        isMemoryFeatureEnabled: () => true,
        isSharedHost: () => false,
        applyEffectiveIdentity,
        sendDeps: {
          listSessions: () => [{
            name: 'deck_alpha_brain',
            projectName: 'alpha',
            contextNamespace: { scope: 'personal', userId: 'u_owner', projectId: PROJ_A },
            role: 'brain',
            state: 'running',
            runtimeType: 'transport',
          }] as any,
        },
      },
    );

    const out = await handlers[MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE]({ text: '输出风格：先给结论' }) as Record<string, any>;
    expect(out.status).toBe('ok');
    expect(out.scope).toBe(SESSION_IDENTITY_SCOPES.PROJECT);
    expect(out.projectKey).toBe(PROJ_A);
    expect(out.action).toBe('added');
    expect(out.totalPreferences).toBe(1);
    expect(out.localOverride).toBe(false);
    expect(legacySavePrefMock).not.toHaveBeenCalled();
    expect(applyEffectiveIdentity).toHaveBeenCalled();

    const out2 = await handlers[MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE]({ text: '输出风格：先给代码再解释' }) as Record<string, any>;
    expect(out2).toMatchObject({ status: 'ok', action: 'merged', deduplicated: true, totalPreferences: 1 });
    expect(legacySavePrefMock).not.toHaveBeenCalled();

    // Shared participant turn remains strictly blocked
    const participantHandlers = createMemoryMcpToolHandlers(
      {
        sessionName: 'deck_alpha_brain',
        projectName: 'alpha',
        serverId: 'srv_1',
        userId: 'u_guest',
        namespace: { scope: 'personal', userId: 'u_guest', projectId: PROJ_A },
        isParticipantTurn: true,
      } as any,
      {
        savePreference: legacySavePrefMock,
        isMemoryFeatureEnabled: () => true,
      },
    );
    expect(await participantHandlers[MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE]({ text: 'blocked' })).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
    });

    // Disabled preferences feature flag keeps returning disabled
    const disabledHandlers = createMemoryMcpToolHandlers(
      {
        sessionName: 'deck_alpha_brain',
        projectName: 'alpha',
        serverId: 'srv_1',
        userId: 'u_owner',
        namespace: { scope: 'personal', userId: 'u_owner', projectId: PROJ_A },
        isParticipantTurn: false,
      } as any,
      {
        isMemoryFeatureEnabled: () => false,
      },
    );
    expect(await disabledHandlers[MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE]({ text: 'x' })).toMatchObject({
      status: 'disabled',
    });
  });
});
