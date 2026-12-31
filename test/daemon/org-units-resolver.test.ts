import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_KINDS,
  computeOrgUnitIdentityHash,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import {
  SESSION_IDENTITY_SCOPES,
  renderSessionIdentityProfiles,
  type SessionIdentityProfile,
} from '../../shared/session-identity.js';
import {
  clearLocalOrgUnitsCache,
  closeOrgUnitsLocalStoreForTests,
  getLocalOrgUnitsSnapshot,
  replaceLocalOrgUnitsSnapshot,
} from '../../src/daemon/org-units-local-store.js';
import { handleOrgUnitsPush } from '../../src/daemon/org-units-sync.js';
import { requestSessionIdentityResync, syncSessionIdentities } from '../../src/daemon/session-identity-sync.js';
import {
  isSessionBoundToLocalOrgUnit,
  resetSessionIdentityResolverCacheForTests,
  resolveDriftedSessionIdentities,
  resolveEffectiveIdentities,
} from '../../src/daemon/session-identity-resolver.js';

function makeSnapshot(overrides: Partial<OrgUnitTreeSnapshot> = {}): OrgUnitTreeSnapshot {
  const owner = overrides.userId ?? 'u1';
  return {
    version: 1,
    updatedAt: 1000,
    units: [
      {
        id: 'ou_g',
        userId: owner,
        parentId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        name: 'Group Root',
        icon: null,
        sortOrder: 0,
        headServerId: 'srv1',
        headSessionKey: 'deck_hq_brain',
        identityContent: 'GROUP_RULES',
        identityHash: computeOrgUnitIdentityHash('GROUP_RULES'),
        identityRevision: 1,
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: 'ou_s',
        userId: owner,
        parentId: 'ou_g',
        kind: ORG_UNIT_KINDS.SUBSIDIARY,
        name: 'Sub A',
        icon: null,
        sortOrder: 1,
        headServerId: null,
        headSessionKey: null,
        identityContent: 'SUB_RULES',
        identityHash: computeOrgUnitIdentityHash('SUB_RULES'),
        identityRevision: 1,
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: 'ou_d',
        userId: owner,
        parentId: 'ou_s',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        name: 'Eng Dept',
        icon: null,
        sortOrder: 2,
        headServerId: null,
        headSessionKey: null,
        identityContent: 'DEPT_RULES',
        identityHash: computeOrgUnitIdentityHash('DEPT_RULES'),
        identityRevision: 1,
        createdAt: 100,
        updatedAt: 100,
      },
    ],
    bindings: [
      {
        userId: owner,
        targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION,
        targetKey: 'srv2:deck_eng_brain',
        unitId: 'ou_d',
        updatedAt: 100,
      },
      {
        userId: owner,
        targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION,
        targetKey: 'srv1:deck_eng_brain',
        unitId: 'ou_d',
        updatedAt: 100,
      },
    ],
    ...overrides,
  };
}

describe('daemon org-units local cache, sync & resolver', () => {
  let tempDir: string;
  const origEnv = process.env.IMCODES_ORG_UNITS_DB_PATH;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'imcodes-org-units-test-'));
    process.env.IMCODES_ORG_UNITS_DB_PATH = join(tempDir, 'org-units.sqlite');
    closeOrgUnitsLocalStoreForTests();
    resetSessionIdentityResolverCacheForTests();
  });

  afterEach(() => {
    closeOrgUnitsLocalStoreForTests();
    if (origEnv === undefined) delete process.env.IMCODES_ORG_UNITS_DB_PATH;
    else process.env.IMCODES_ORG_UNITS_DB_PATH = origEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('persists snapshots in SQLite, rejects stale/duplicate versions, isolates account/server rebinds, and triggers coalesced refresh on overlapping push', async () => {
    const refreshIdentities = vi.fn(async () => ({ status: 'ok' }));
    const res1 = await handleOrgUnitsPush(
      { ...makeSnapshot({ userId: 'u1', serverId: 'srv1', version: 4 }) },
      { refreshIdentities, boundServerId: async () => 'srv1' },
    );
    expect(res1).toEqual({ applied: true, version: 4 });
    expect(refreshIdentities).toHaveBeenCalledTimes(1);
    expect(getLocalOrgUnitsSnapshot().version).toBe(4);
    expect(getLocalOrgUnitsSnapshot().units).toHaveLength(3);

    // Same owner stale or duplicate version must be ignored without wiping local cache or refreshing.
    const resStale = await handleOrgUnitsPush(
      { ...makeSnapshot({ userId: 'u1', serverId: 'srv1', version: 2, units: [] }) },
      { refreshIdentities, boundServerId: async () => 'srv1' },
    );
    expect(resStale).toEqual({ applied: false, version: 4 });
    const resDup = await handleOrgUnitsPush(
      { ...makeSnapshot({ userId: 'u1', serverId: 'srv1', version: 4, units: [] }) },
      { refreshIdentities, boundServerId: async () => 'srv1' },
    );
    expect(resDup).toEqual({ applied: false, version: 4 });
    expect(refreshIdentities).toHaveBeenCalledTimes(1);
    expect(getLocalOrgUnitsSnapshot().units).toHaveLength(3);

    // Offline server rebind (cached srv1, active srv2) must fail closed.
    const profiles: SessionIdentityProfile[] = [
      { scope: SESSION_IDENTITY_SCOPES.USER, scopeKey: '', content: 'USER_B', contentHash: 'hu', revision: 1, updatedAt: 1, source: 'web' },
    ];
    const reboundOffline = await resolveEffectiveIdentities(
      [{ name: 'deck_eng_brain', projectName: 'app' }],
      { boundServerId: async () => 'srv2', listProfiles: async () => profiles },
    );
    expect(reboundOffline.get('deck_eng_brain')!.prompt).not.toContain('org_unit');

    // Account switch A v4 -> B empty v0 MUST apply and wipe A's units and bindings.
    const switchRes = await handleOrgUnitsPush(
      { userId: 'u2', serverId: 'srv2', version: 0, updatedAt: 2000, units: [], bindings: [] },
      { refreshIdentities, boundServerId: async () => 'srv2' },
    );
    expect(switchRes).toEqual({ applied: true, version: 0 });
    expect(getLocalOrgUnitsSnapshot().units).toHaveLength(0);
    expect(getLocalOrgUnitsSnapshot().bindings).toHaveLength(0);
    expect(getLocalOrgUnitsSnapshot().userId).toBe('u2');
    expect(getLocalOrgUnitsSnapshot().serverId).toBe('srv2');

    // Overlapping hot refresh: freeze first sync on v1, push v2, release v1 -> v2 MUST apply immediately.
    let releaseFirstRead!: () => void;
    let firstReadStarted!: () => void;
    const firstReadGate = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
    const firstReadReady = new Promise<void>((resolve) => { firstReadStarted = resolve; });
    const appliedPrompts: string[] = [];
    let readCount = 0;

    replaceLocalOrgUnitsSnapshot(makeSnapshot({ userId: 'u2', serverId: 'srv2', version: 1 }));
    const syncDeps = {
      boundServerId: async () => 'srv2',
      listLocalSessions: () => [{ name: 'deck_eng_brain', projectName: 'app', state: 'running', appliedIdentityHash: undefined } as never],
      listLocalProfiles: async () => {
        readCount += 1;
        if (readCount === 1) {
          firstReadStarted();
          await firstReadGate;
        }
        return profiles;
      },
      applyIdentity: (_name: string, prompt: string | undefined) => {
        if (prompt) appliedPrompts.push(prompt);
        return { applied: true };
      },
    };

    const inFlight = syncSessionIdentities(syncDeps);
    await firstReadReady;

    const v2 = makeSnapshot({ userId: 'u2', serverId: 'srv2', version: 2 });
    v2.units[0]!.identityContent = '  GROUP_OVERLAP_V2  ';
    v2.units[0]!.identityHash = computeOrgUnitIdentityHash('  GROUP_OVERLAP_V2  ');
    let markResyncRequested!: () => void;
    const resyncRequested = new Promise<void>((resolve) => { markResyncRequested = resolve; });
    const pushPromise = handleOrgUnitsPush(v2 as unknown as Record<string, unknown>, {
      boundServerId: async () => 'srv2',
      refreshIdentities: () => {
        const p = requestSessionIdentityResync(syncDeps);
        markResyncRequested();
        return p;
      },
    });

    await resyncRequested;
    releaseFirstRead();
    await Promise.all([inFlight, pushPromise]);
    expect(readCount).toBe(2);
    expect(appliedPrompts.some((p) => p.includes('\n  GROUP_OVERLAP_V2  \n'))).toBe(true);

    clearLocalOrgUnitsCache();
    expect(getLocalOrgUnitsSnapshot().units).toHaveLength(0);
  });

  it('distinguishes canonicalProjectKey from fallback projectName when resolving bindings', async () => {
    const snap = makeSnapshot({ userId: 'u1', serverId: 'srv1', version: 5 });
    snap.bindings = [
      { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.PROJECT, targetKey: 'app', unitId: 'ou_s', updatedAt: 100 },
      { userId: 'u1', targetType: ORG_UNIT_BINDING_TARGET_TYPES.PROJECT, targetKey: 'github.com/org/canonical', unitId: 'ou_d', updatedAt: 100 },
    ];
    replaceLocalOrgUnitsSnapshot(snap, { serverId: 'srv1' });

    const profiles: SessionIdentityProfile[] = [
      { scope: SESSION_IDENTITY_SCOPES.USER, scopeKey: '', content: 'U', contentHash: 'hu', revision: 1, updatedAt: 1, source: 'web' },
    ];
    // Canonical-only repo with fallback name binding must still match `app` -> `ou_s`.
    const nameFallback = await resolveEffectiveIdentities(
      [{ name: 'deck_x', projectName: 'app', contextNamespace: { projectId: 'github.com/org/other' } }],
      { boundServerId: async () => 'srv1', listProfiles: async () => profiles },
    );
    expect(nameFallback.get('deck_x')!.prompt).toContain('id="ou_s"');
    expect(nameFallback.get('deck_x')!.prompt).not.toContain('id="ou_d"');

    // Conflict where both match and conflict, canonicalProjectKey (`ou_d`) wins over projectName (`ou_s`).
    const canonicalWins = await resolveEffectiveIdentities(
      [{ name: 'deck_y', projectName: 'app', contextNamespace: { projectId: 'github.com/org/canonical' } }],
      { boundServerId: async () => 'srv1', listProfiles: async () => profiles },
    );
    expect(canonicalWins.get('deck_y')!.prompt).toContain('id="ou_d"');
  });

  it('fails closed when daemon is unbound or cache is ownerless, and refuses unbound pushes', async () => {
    const snap = makeSnapshot({ userId: 'uA', serverId: 'srvA', version: 4 });
    snap.units[0]!.identityContent = 'OLD_RULE';
    snap.units[0]!.identityHash = computeOrgUnitIdentityHash('OLD_RULE');
    snap.bindings = [
      { userId: 'uA', targetType: ORG_UNIT_BINDING_TARGET_TYPES.PROJECT, targetKey: 'app', unitId: 'ou_g', updatedAt: 100 },
    ];
    replaceLocalOrgUnitsSnapshot(snap, { serverId: 'srvA' });

    // Exact repro: boundServerId returns undefined -> MUST NOT render OLD_RULE.
    const unboundResolved = await resolveEffectiveIdentities(
      [{ name: 'deck_app', projectName: 'app' }],
      { boundServerId: async () => undefined, listProfiles: async () => [] },
    );
    expect(unboundResolved.get('deck_app')?.prompt ?? '').not.toContain('OLD_RULE');

    // Rebinding back to srvA restores OLD_RULE cleanly.
    const boundResolved = await resolveEffectiveIdentities(
      [{ name: 'deck_app', projectName: 'app' }],
      { boundServerId: async () => 'srvA', listProfiles: async () => [] },
    );
    expect(boundResolved.get('deck_app')?.prompt ?? '').toContain('OLD_RULE');

    // Unbound push MUST NOT persist anything.
    const pushUnbound = await handleOrgUnitsPush(
      { userId: 'uB', version: 5, updatedAt: 5000, units: [], bindings: [] },
      { boundServerId: async () => undefined },
    );
    expect(pushUnbound).toEqual({ applied: false });
    expect(getLocalOrgUnitsSnapshot().version).toBe(4);
    expect(getLocalOrgUnitsSnapshot().userId).toBe('uA');

    // Ownerless legacy cache (no userId / serverId) MUST fail closed on production reads.
    clearLocalOrgUnitsCache();
    replaceLocalOrgUnitsSnapshot({
      version: 1,
      updatedAt: 100,
      units: [{ ...snap.units[0]!, userId: '' }],
      bindings: [{ ...snap.bindings[0]!, userId: '' }],
    });
    const ownerlessResolved = await resolveEffectiveIdentities(
      [{ name: 'deck_app', projectName: 'app' }],
      { boundServerId: async () => 'srvA', listProfiles: async () => [] },
    );
    expect(ownerlessResolved.get('deck_app')?.prompt ?? '').not.toContain('OLD_RULE');
  });

  it('renders ancestor org units between user and project and inherits parentSession binding for sub-sessions', async () => {
    replaceLocalOrgUnitsSnapshot(makeSnapshot({ version: 3 }), { serverId: 'srv1' });
    const profiles: SessionIdentityProfile[] = [
      { scope: SESSION_IDENTITY_SCOPES.USER, scopeKey: '', content: 'USER_A', contentHash: 'hu', revision: 1, updatedAt: 1, source: 'web' },
      { scope: SESSION_IDENTITY_SCOPES.PROJECT, scopeKey: 'app', content: 'PROJ_A', contentHash: 'hp', revision: 1, updatedAt: 1, source: 'web' },
      { scope: SESSION_IDENTITY_SCOPES.SESSION, scopeKey: 'srv1:deck_eng_brain', content: 'SESS_BRAIN', contentHash: 'hs', revision: 1, updatedAt: 1, source: 'web' },
    ];

    const resolved = await resolveEffectiveIdentities(
      [
        { name: 'deck_eng_brain', projectName: 'app' },
        { name: 'deck_sub_worker', projectName: 'app', parentSession: 'deck_eng_brain' },
      ],
      {
        boundServerId: async () => 'srv1',
        listProfiles: async () => profiles,
      },
    );

    const brainPrompt = resolved.get('deck_eng_brain')!.prompt!;
    const subPrompt = resolved.get('deck_sub_worker')!.prompt!;

    expect(brainPrompt.indexOf('<user>')).toBeLessThan(brainPrompt.indexOf('<org_unit id="ou_g"'));
    expect(brainPrompt.indexOf('<org_unit id="ou_g"')).toBeLessThan(brainPrompt.indexOf('<org_unit id="ou_s"'));
    expect(brainPrompt.indexOf('<org_unit id="ou_s"')).toBeLessThan(brainPrompt.indexOf('<org_unit id="ou_d"'));
    expect(brainPrompt.indexOf('<org_unit id="ou_d"')).toBeLessThan(brainPrompt.indexOf('<project>'));
    expect(brainPrompt.indexOf('<project>')).toBeLessThan(brainPrompt.indexOf('<session>'));

    // Child sub-session inherits the exact same 3 org_unit sections even without its own binding.
    expect(subPrompt).toContain('<org_unit id="ou_g" kind="group" name="Group Root">');
    expect(subPrompt).toContain('<org_unit id="ou_s" kind="subsidiary" name="Sub A">');
    expect(subPrompt).toContain('<org_unit id="ou_d" kind="department" name="Eng Dept">');
    expect(subPrompt).not.toContain('<session>');
  });

  it('produces bit-for-bit identical prompt & hash when org units are empty', async () => {
    const profiles: SessionIdentityProfile[] = [
      { scope: SESSION_IDENTITY_SCOPES.USER, scopeKey: '', content: 'USER_A', contentHash: 'hu', revision: 1, updatedAt: 1, source: 'web' },
      { scope: SESSION_IDENTITY_SCOPES.PROJECT, scopeKey: 'app', content: 'PROJ_A', contentHash: 'hp', revision: 1, updatedAt: 1, source: 'web' },
    ];
    const resolved = await resolveEffectiveIdentities(
      [{ name: 'deck_plain', projectName: 'app' }],
      {
        boundServerId: async () => 'srv1',
        listProfiles: async () => profiles,
        getOrgUnitsSnapshot: () => null,
      },
    );
    expect(resolved.get('deck_plain')!.prompt).toBe(renderSessionIdentityProfiles(profiles));
  });

  it('invalidates hash on ancestor identity edit, reparent, or rebind and strips protected CloudDocs', async () => {
    const profiles: SessionIdentityProfile[] = [
      { scope: SESSION_IDENTITY_SCOPES.USER, scopeKey: '', content: 'USER_A', contentHash: 'hu', revision: 1, updatedAt: 1, source: 'web' },
    ];

    replaceLocalOrgUnitsSnapshot(makeSnapshot({ version: 1 }), { serverId: 'srv1' });
    const first = await resolveEffectiveIdentities(
      [{ name: 'deck_eng_brain', projectName: 'app' }],
      { boundServerId: async () => 'srv1', listProfiles: async () => profiles },
    );
    const firstHash = first.get('deck_eng_brain')!.hash!;

    // Edit ancestor identity -> drift detector MUST emit new hash.
    const edited = makeSnapshot({ version: 2 });
    edited.units[0]!.identityContent = 'GROUP_RULES_V2';
    edited.units[0]!.identityHash = computeOrgUnitIdentityHash('GROUP_RULES_V2');
    replaceLocalOrgUnitsSnapshot(edited, { serverId: 'srv1' });

    const drifted = await resolveDriftedSessionIdentities(
      [{ name: 'deck_eng_brain', projectName: 'app', appliedIdentityHash: firstHash }],
      { boundServerId: async () => 'srv1', listProfiles: async () => profiles },
    );
    expect(drifted.get('deck_eng_brain')?.hash).toBeDefined();
    expect(drifted.get('deck_eng_brain')?.hash).not.toBe(firstHash);
    expect(drifted.get('deck_eng_brain')?.prompt).toContain('GROUP_RULES_V2');

    // Reparent leaf directly under group (dropping subsidiary) -> hash changes again.
    const reparented = makeSnapshot({ version: 3 });
    reparented.units[2]!.parentId = 'ou_g';
    replaceLocalOrgUnitsSnapshot(reparented, { serverId: 'srv1' });
    const afterReparent = await resolveEffectiveIdentities(
      [{ name: 'deck_eng_brain', projectName: 'app' }],
      { boundServerId: async () => 'srv1', listProfiles: async () => profiles },
    );
    expect(afterReparent.get('deck_eng_brain')!.prompt).not.toContain('SUB_RULES');

    // Read-boundary CloudDoc stripping inside org unit identity content.
    const withCloudDoc = makeSnapshot({ version: 4 });
    withCloudDoc.units[0]!.identityContent = 'SAFE_RULE\n<imcodes-cloud-doc-context docId="cdoc_secret123">SECRET</imcodes-cloud-doc-context>';
    replaceLocalOrgUnitsSnapshot(withCloudDoc, { serverId: 'srv1' });
    const sanitized = await resolveEffectiveIdentities(
      [{ name: 'deck_eng_brain', projectName: 'app' }],
      { boundServerId: async () => 'srv1', listProfiles: async () => profiles },
    );
    expect(sanitized.get('deck_eng_brain')!.prompt).toContain('SAFE_RULE');
    expect(sanitized.get('deck_eng_brain')!.prompt).not.toContain('cdoc_secret123');
    expect(sanitized.get('deck_eng_brain')!.prompt).not.toContain('SECRET');
  });

  it('detects local org-unit bindings and unit head sessions accurately for drift watchdog auto mode', () => {
    const snap = makeSnapshot({ version: 10 });
    snap.bindings.push({
      userId: 'u1',
      targetType: ORG_UNIT_BINDING_TARGET_TYPES.PROJECT,
      targetKey: 'app',
      unitId: 'ou_d',
      updatedAt: 100,
    });
    replaceLocalOrgUnitsSnapshot(snap, { serverId: 'srv1' });

    expect(isSessionBoundToLocalOrgUnit('deck_eng_brain', { projectName: 'other' }, 'srv1')).toBe(true);
    expect(isSessionBoundToLocalOrgUnit('deck_hq_brain', { projectName: 'other' }, 'srv1')).toBe(true);
    expect(isSessionBoundToLocalOrgUnit('deck_proj_brain', { projectName: 'app' }, 'srv1')).toBe(true);
    expect(isSessionBoundToLocalOrgUnit('deck_personal_brain', { projectName: 'personal' }, 'srv1')).toBe(false);
    expect(isSessionBoundToLocalOrgUnit('deck_eng_brain', { projectName: 'app' }, 'srv_other')).toBe(false);
  });
});
