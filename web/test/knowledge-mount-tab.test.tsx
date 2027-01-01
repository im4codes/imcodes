import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildKnowledgeProjectOptions } from '../src/components/memory-center/knowledge-mount-api.js';
import { MemoryCenterPanel } from '../src/components/memory-center/MemoryCenterPanel.js';
import {
  clearMemoryCenterState,
  openMemoryCenterPanel,
} from '../src/components/memory-center/memory-center-store.js';
import { applyOrgUnitsSnapshot, resetOrgUnitsStore } from '../src/stores/org-units-store.js';
import { COOKIE_CSRF } from '@shared/cookie-names.js';
import { ORG_UNIT_BINDING_TARGET_TYPES } from '@shared/org-units.js';
import { sessionIdentitySessionKey } from '@shared/session-identity.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
  }),
}));

function makeOverview(overrides: Record<string, unknown> = {}) {
  return {
    scopeType: 'project',
    scopeId: 'repo/app',
    inheritUserMounts: true,
    explicitInheritPrefAtCurrentScope: false,
    ownMounts: [],
    inheritedMounts: [],
    legacyPins: [],
    effectiveL0: {
      entries: [],
      effectiveDocIds: [],
      effectiveDocCount: 0,
      foldedFolderCount: 0,
      inheritUserMounts: true,
      visibility: 'actor_private',
      fingerprint: 'fp_1',
      renderedBlock: '',
      estimatedTokens: 0,
    },
    visibility: 'actor_private',
    ...overrides,
  };
}

describe('KnowledgeMountTab (Tab 2 in MemoryCenterPanel)', () => {
  const requests: Array<{ url: string; method: string; body: string | null }> = [];

  beforeEach(() => {
    requests.length = 0;
    clearMemoryCenterState();
    resetOrgUnitsStore();
    document.cookie = `${COOKIE_CSRF}=test-csrf; path=/`;
    applyOrgUnitsSnapshot({
      version: 1,
      updatedAt: 1,
      units: [
        { id: 'ou_root', parentId: null, kind: 'group', name: 'Group', icon: null, sortOrder: 0, headServerId: null, headSessionKey: null, identityContent: '', identityHash: '', identityRevision: 1, createdAt: 1, updatedAt: 1 },
        { id: 'ou_ops', parentId: 'ou_root', kind: 'department', name: 'Ops Dept', icon: null, sortOrder: 1, headServerId: null, headSessionKey: null, identityContent: '', identityHash: '', identityRevision: 1, createdAt: 1, updatedAt: 1 },
      ],
      bindings: [
        { id: 'b1', orgUnitId: 'ou_root', serverId: 'srv_1', sessionName: null, projectKey: 'repo/app', canonicalProjectKey: 'repo/app', createdAt: 1, updatedAt: 1 },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    clearMemoryCenterState();
    vi.unstubAllGlobals();
  });

  it('renders own/inherited/legacy mounts, toggles inheritUserMounts & own mode, restores parent exclude, views scoped L1 outline, migrates pin, and mounts via picker', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : null;
      requests.push({ url, method, body });

      if (url.includes('/api/knowledge-mounts/folder-outline/')) {
        return new Response(JSON.stringify({
          ok: true,
          folderId: 'f_big',
          folderName: 'Yunke Ops',
          docCount: 22,
          folderCount: 2,
          indexedCount: 20,
          lexicalOnlyCount: 2,
          pendingCount: 0,
          unsupportedCount: 0,
          totalChunks: 88,
          docs: [],
          markdown: '# Yunke Ops — L1 Outline (22 docs, 2 subfolders)',
          visibility: 'actor_private',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/cloud-docs?')) {
        return new Response(JSON.stringify({
          folders: [{ id: 'f_new', userId: 'u1', parentId: null, name: 'Architecture', createdAt: 1, updatedAt: 2 }],
          docs: [{ id: 'd_new', userId: 'u1', folderId: null, name: 'Spec.md', ext: '.md', mimeType: 'text/markdown', sizeBytes: 120, docVersion: 1, createdAt: 1, updatedAt: 2 }],
          sharedFolders: [],
          sharedDocs: [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/knowledge-mounts') && method === 'GET') {
        return new Response(JSON.stringify(makeOverview({
          ownMounts: [
            {
              id: 'km_own_1',
              userId: 'u1',
              scopeType: 'project',
              scopeId: 'repo/app',
              targetType: 'cloud_folder',
              targetId: 'f_big',
              mountMode: 'active',
              note: '',
              createdAt: 1,
              updatedAt: 2,
              targetName: 'Yunke Ops',
              accessibleDocCount: 22,
              indexStatus: 'indexed',
              missing: false,
            },
            {
              id: 'km_own_del',
              userId: 'u1',
              scopeType: 'project',
              scopeId: 'repo/app',
              targetType: 'cloud_doc',
              targetId: 'd_gone',
              mountMode: 'active',
              note: '',
              createdAt: 1,
              updatedAt: 2,
              targetName: 'd_gone',
              accessibleDocCount: 0,
              missing: true,
            },
          ],
          inheritedMounts: [
            {
              id: 'km_inh_1',
              userId: 'u1',
              scopeType: 'user',
              scopeId: '',
              targetType: 'cloud_doc',
              targetId: 'd_global',
              mountMode: 'active',
              note: '',
              createdAt: 1,
              updatedAt: 2,
              targetName: 'GlobalGuide.md',
              targetSummary: 'Global guide summary',
              indexStatus: 'indexed',
              accessibleDocCount: 1,
              sourceScopeType: 'user',
              sourceScopeId: '',
              effectiveMode: 'active',
              overriddenByMountId: null,
            },
            {
              id: 'km_inh_parent_excl',
              userId: 'u1',
              scopeType: 'org_unit',
              scopeId: 'ou_root',
              targetType: 'cloud_doc',
              targetId: 'd_parent_excl',
              mountMode: 'exclude',
              note: '',
              createdAt: 1,
              updatedAt: 2,
              targetName: 'ParentExcluded.md',
              indexStatus: 'indexed',
              accessibleDocCount: 1,
              sourceScopeType: 'org_unit',
              sourceScopeId: 'ou_root',
              effectiveMode: 'exclude',
              overriddenByMountId: null,
            },
          ],
          legacyPins: [
            {
              id: 'legacy:cloud_folder:f_leg',
              userId: 'u1',
              scopeType: 'user',
              scopeId: '',
              targetType: 'cloud_folder',
              targetId: 'f_leg',
              mountMode: 'active',
              note: '',
              createdAt: 1,
              updatedAt: 2,
              targetName: 'LegacyPinFolder',
              accessibleDocCount: 4,
              indexStatus: 'lexical_only',
              fromLegacyPin: true,
            },
          ],
          effectiveL0: {
            entries: [],
            effectiveDocIds: [],
            effectiveDocCount: 23,
            foldedFolderCount: 1,
            inheritUserMounts: true,
            visibility: 'actor_private',
            fingerprint: 'fp_1',
            renderedBlock: '',
            estimatedTokens: 310,
          },
        })), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, mount: { id: 'km_x' }, pref: { inheritUserMounts: false } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const onOpenCloudDoc = vi.fn();
    openMemoryCenterPanel({
      tab: 'knowledge',
      scopeType: 'project',
      scopeId: 'repo/app',
      projectKey: 'repo/app',
      serverId: 'srv_1',
      accountUserId: 'u1',
    });

    const { getByTestId, findByTestId, findByText } = render(
      <MemoryCenterPanel
        onOpenCloudDoc={onOpenCloudDoc}
        availableProjects={[{ key: 'repo/app', label: 'App (repo/app)', serverId: 'srv_1' }]}
      />,
    );

    await findByTestId('km-row-own-f_big');
    expect(getByTestId('km-row-own-d_gone').textContent).toContain('memoryCenter.knowledge.missingBadge');
    expect(getByTestId('km-row-inherited-d_global')).toBeTruthy();
    expect(getByTestId('km-row-legacy-f_leg')).toBeTruthy();

    // Open L1 outline passes current project scope.
    fireEvent.click(getByTestId('km-outline-f_big'));
    const outlineCard = await findByTestId('km-outline-card');
    expect(outlineCard.textContent).toContain('Yunke Ops — L1 Outline');
    expect(requests.some((r) => r.url.includes('/folder-outline/f_big') && r.url.includes('projectKey=repo%2Fapp'))).toBe(true);

    // Direct toggle on own mount switches active -> exclude.
    fireEvent.click(getByTestId('km-own-toggle-km_own_1'));
    await waitFor(() => {
      expect(requests.some((r) => r.method === 'POST' && r.body?.includes('"targetId":"f_big"') && r.body?.includes('"mountMode":"exclude"'))).toBe(true);
    });

    // Parent-excluded item with NO override clicks Restore -> MUST save mountMode='active' (NOT 'exclude'!).
    fireEvent.click(getByTestId('km-toggle-d_parent_excl'));
    await waitFor(() => {
      expect(requests.some((r) => r.method === 'POST' && r.body?.includes('"targetId":"d_parent_excl"') && r.body?.includes('"mountMode":"active"'))).toBe(true);
    });

    // Toggle inheritUserMounts off.
    fireEvent.click(getByTestId('km-only-current-scope-checkbox'));
    await waitFor(() => {
      expect(requests.some((r) => r.method === 'PUT' && r.url.includes('/api/knowledge-mounts/prefs') && r.body?.includes('"inheritUserMounts":false'))).toBe(true);
    });

    // Exclude inherited active mount here.
    fireEvent.click(getByTestId('km-toggle-d_global'));
    await waitFor(() => {
      expect(requests.some((r) => r.method === 'POST' && r.url.includes('/api/knowledge-mounts?') && r.body?.includes('"targetId":"d_global"') && r.body?.includes('"mountMode":"exclude"'))).toBe(true);
    });

    // Migrate legacy global pin to current project.
    fireEvent.click(getByTestId('km-migrate-f_leg'));
    await waitFor(() => {
      expect(requests.some((r) => r.method === 'POST' && r.url.includes('/migrate-legacy-pin') && r.body?.includes('"targetId":"f_leg"'))).toBe(true);
    });

    // Open doc from inherited row.
    fireEvent.click(await findByText('GlobalGuide.md'));
    expect(onOpenCloudDoc).toHaveBeenCalledWith('d_global');

    // Open picker and mount a folder.
    fireEvent.click(getByTestId('km-add-mount-btn'));
    const pickBtn = await findByTestId('km-pick-folder-f_new');
    fireEvent.click(pickBtn);
    await waitFor(() => {
      expect(requests.some((r) => r.method === 'POST' && r.body?.includes('"targetId":"f_new"'))).toBe(true);
    });
  });

  it('slices context per layer and drops late responses from previous scope switches', async () => {
    let resolveDept!: (res: Response) => void;
    const deptPromise = new Promise<Response>((r) => { resolveDept = r; });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      requests.push({ url, method, body: null });
      if (url.includes('scopeType=org_unit')) {
        return deptPromise;
      }
      if (url.includes('scopeType=user')) {
        return new Response(JSON.stringify(makeOverview({
          scopeType: 'user',
          scopeId: '',
          ownMounts: [{
            id: 'km_user_only',
            userId: 'u1',
            scopeType: 'user',
            scopeId: '',
            targetType: 'cloud_doc',
            targetId: 'd_user_only',
            mountMode: 'active',
            note: '',
            createdAt: 1,
            updatedAt: 2,
            targetName: 'GlobalDoc.md',
            accessibleDocCount: 1,
            indexStatus: 'indexed',
          }],
        })), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify(makeOverview({
        ownMounts: [{
          id: 'km_proj_only',
          userId: 'u1',
          scopeType: 'project',
          scopeId: 'repo/app',
          targetType: 'cloud_doc',
          targetId: 'd_proj_only',
          mountMode: 'active',
          note: '',
          createdAt: 1,
          updatedAt: 2,
          targetName: 'ProjectDoc.md',
          accessibleDocCount: 1,
          indexStatus: 'indexed',
        }],
      })), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    openMemoryCenterPanel({
      tab: 'knowledge',
      scopeType: 'project',
      scopeId: 'repo/app',
      projectKey: 'repo/app',
      orgUnitId: 'ou_ops',
      orgUnitIds: ['ou_root', 'ou_ops'],
      serverId: 'srv_1',
      accountUserId: 'u1',
    });

    const { getByTestId, findByTestId, queryByTestId } = render(<MemoryCenterPanel />);
    await findByTestId('km-row-own-d_proj_only');

    // Switch to Org Unit tab -> MUST NOT send projectKey, MUST clear stale project rows immediately.
    fireEvent.click(getByTestId('km-scope-org'));
    expect(queryByTestId('km-row-own-d_proj_only')).toBeNull();
    await waitFor(() => {
      const deptReq = requests.find((r) => r.url.includes('scopeType=org_unit'));
      expect(deptReq).toBeTruthy();
      expect(deptReq!.url).not.toContain('projectKey=');
    });

    // Switch to Global tab BEFORE dept response resolves -> MUST NOT send projectKey or orgUnitIds.
    fireEvent.click(getByTestId('km-scope-user'));
    await findByTestId('km-row-own-d_user_only');
    const userReq = requests.find((r) => r.url.includes('scopeType=user'));
    expect(userReq).toBeTruthy();
    expect(userReq!.url).not.toContain('projectKey=');
    expect(userReq!.url).not.toContain('orgUnitIds=');

    // Late dept response arrives -> MUST be discarded, GlobalDoc stays visible!
    resolveDept(new Response(JSON.stringify(makeOverview({
      scopeType: 'org_unit',
      scopeId: 'ou_ops',
      ownMounts: [{
        id: 'km_stale_dept',
        userId: 'u1',
        scopeType: 'org_unit',
        scopeId: 'ou_ops',
        targetType: 'cloud_doc',
        targetId: 'd_stale_dept',
        mountMode: 'active',
        note: '',
        createdAt: 1,
        updatedAt: 2,
        targetName: 'StaleDeptDoc.md',
        accessibleDocCount: 1,
        indexStatus: 'indexed',
      }],
    })), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await new Promise((r) => setTimeout(r, 20));
    expect(queryByTestId('km-row-own-d_stale_dept')).toBeNull();
    expect(getByTestId('km-row-own-d_user_only')).toBeTruthy();
  });

  it('lets Cloud Docs quick-mount select a project when opened with no active project', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : null;
      requests.push({ url, method, body });
      if (method === 'GET') {
        return new Response(JSON.stringify(makeOverview()), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ mount: { id: 'km_quick' } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }));

    openMemoryCenterPanel({
      tab: 'knowledge',
      scopeType: 'project',
      scopeId: '',
      projectKey: null,
      accountUserId: 'u1',
      pendingMountTarget: {
        targetType: 'cloud_doc',
        targetId: 'cdoc_quick',
        targetName: 'QuickDoc.md',
      },
    });

    const { getByTestId, findByTestId } = render(
      <MemoryCenterPanel
        availableProjects={[{ key: 'repo/target', label: 'Target Repo', serverId: 'srv_1' }]}
      />,
    );

    const confirmBtn = await findByTestId('km-confirm-pending-mount');
    expect(confirmBtn.hasAttribute('disabled')).toBe(true);

    const projectSelect = getByTestId('km-project-select') as HTMLSelectElement;
    projectSelect.value = 'repo/target';
    projectSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(getByTestId('km-confirm-pending-mount').hasAttribute('disabled')).toBe(false);
    });
    fireEvent.click(getByTestId('km-confirm-pending-mount'));
    await waitFor(() => {
      expect(requests.some((r) => r.method === 'POST' && r.body?.includes('"scopeId":"repo/target"') && r.body?.includes('"targetId":"cdoc_quick"'))).toBe(true);
    });
  });

  it('hides global scope pill and disables mount button in multi-user shared sessions', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(makeOverview()), { status: 200 })));
    openMemoryCenterPanel({
      tab: 'knowledge',
      scopeType: 'project',
      scopeId: 'repo/shared',
      projectKey: 'repo/shared',
      serverId: 'srv_1',
      sharedSession: true,
    });
    const { queryByTestId, findByTestId } = render(<MemoryCenterPanel />);
    await findByTestId('mc-knowledge-tab');
    expect(queryByTestId('km-scope-user')).toBeNull();
    expect((await findByTestId('km-add-mount-btn')).hasAttribute('disabled')).toBe(true);
  });

  it('preserves active session department chain over sibling session and resolves other projects by project binding', async () => {
    applyOrgUnitsSnapshot({
      version: 1,
      updatedAt: 1,
      units: [
        { id: 'ou_a', parentId: null, kind: 'department', name: 'Dept A', icon: null, sortOrder: 0, headServerId: null, headSessionKey: null, identityContent: '', identityHash: '', identityRevision: 1, createdAt: 1, updatedAt: 1 },
        { id: 'ou_b', parentId: null, kind: 'department', name: 'Dept B', icon: null, sortOrder: 1, headServerId: null, headSessionKey: null, identityContent: '', identityHash: '', identityRevision: 1, createdAt: 1, updatedAt: 1 },
        { id: 'ou_c', parentId: null, kind: 'department', name: 'Dept C', icon: null, sortOrder: 2, headServerId: null, headSessionKey: null, identityContent: '', identityHash: '', identityRevision: 1, createdAt: 1, updatedAt: 1 },
      ],
      bindings: [
        { id: 'b1', unitId: 'ou_a', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: sessionIdentitySessionKey('srv_1', 'deck_sibling'), createdAt: 1, updatedAt: 1 },
        { id: 'b2', unitId: 'ou_b', targetType: ORG_UNIT_BINDING_TARGET_TYPES.SESSION, targetKey: sessionIdentitySessionKey('srv_1', 'deck_actual'), createdAt: 1, updatedAt: 1 },
        { id: 'b3', unitId: 'ou_c', targetType: ORG_UNIT_BINDING_TARGET_TYPES.PROJECT, targetKey: 'docs-name', createdAt: 1, updatedAt: 1 },
      ],
    });

    const projects = buildKnowledgeProjectOptions(
      [
        { name: 'deck_sibling', project: 'codedeck', contextNamespace: { projectId: 'github.com/im4codes/imcodes' } },
        { name: 'deck_actual', project: 'codedeck', contextNamespace: { projectId: 'github.com/im4codes/imcodes' } },
        { name: 'deck_docs_other', project: 'docs-name', contextNamespace: { projectId: 'github.com/im4codes/docs' } },
      ],
      { name: 'deck_actual', project: 'codedeck', contextNamespace: { projectId: 'github.com/im4codes/imcodes' } },
      'srv_1',
    );
    expect(projects[0]?.sessionName).toBe('deck_actual');
    expect(projects[1]?.sessionName).toBeNull();
    expect(projects[1]?.projectName).toBe('docs-name');

    const seenUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      seenUrls.push(url);
      if (url.includes('/folder-outline/')) {
        return new Response(JSON.stringify({ ok: true, folderId: 'f_1', folderName: 'F1', docCount: 1, folderCount: 0, docs: [], markdown: '# F1', visibility: 'actor_private' }), { status: 200 });
      }
      return new Response(JSON.stringify(makeOverview({
        scopeType: 'project',
        scopeId: url.includes('docs') ? 'github.com/im4codes/docs' : 'github.com/im4codes/imcodes',
        ownMounts: [{
          id: 'km_f1',
          userId: 'u1',
          scopeType: 'project',
          scopeId: 'github.com/im4codes/imcodes',
          targetType: 'cloud_folder',
          targetId: 'f_1',
          mountMode: 'active',
          note: '',
          createdAt: 1,
          updatedAt: 2,
          targetName: 'F1',
          accessibleDocCount: 18,
          indexStatus: 'indexed',
          missing: false,
        }],
      })), { status: 200 });
    }));

    openMemoryCenterPanel({
      tab: 'knowledge',
      scopeType: 'project',
      scopeId: 'github.com/im4codes/imcodes',
      projectKey: 'github.com/im4codes/imcodes',
      canonicalProjectKey: 'github.com/im4codes/imcodes',
      sessionName: 'deck_actual',
      serverId: 'srv_1',
    });

    const { getByTestId, findByTestId } = render(<MemoryCenterPanel availableProjects={projects} />);
    await findByTestId('km-outline-f_1');
    expect(seenUrls.some((u) => u.includes('projectKey=github.com%2Fim4codes%2Fimcodes') && u.includes('orgUnitIds=ou_b'))).toBe(true);
    expect(seenUrls.some((u) => u.includes('orgUnitIds=ou_a'))).toBe(false);

    fireEvent.click(getByTestId('km-outline-f_1'));
    await waitFor(() => {
      expect(seenUrls.some((u) => u.includes('/folder-outline/f_1') && u.includes('orgUnitIds=ou_b'))).toBe(true);
    });

    const projectSelect = getByTestId('km-project-select') as HTMLSelectElement;
    projectSelect.value = 'github.com/im4codes/docs';
    projectSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(seenUrls.some((u) => u.includes('projectKey=github.com%2Fim4codes%2Fdocs') && u.includes('orgUnitIds=ou_c'))).toBe(true);
    });
  });

  it('clears in-flight write busy state immediately when switching scope and ignores late resolve/reject', async () => {
    let resolvePrefs!: (res: Response) => void;
    let rejectPrefs!: (err: Error) => void;
    let prefsCall = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (init?.method === 'PUT' && url.includes('/prefs')) {
        prefsCall += 1;
        return new Promise<Response>((resolve, reject) => {
          if (prefsCall === 1) resolvePrefs = resolve;
          else rejectPrefs = reject;
        });
      }
      const isOrg = url.includes('scopeType=org_unit');
      return new Response(JSON.stringify(makeOverview({
        scopeType: isOrg ? 'org_unit' : 'project',
        scopeId: isOrg ? 'ou_1' : 'repo/a',
        inheritUserMounts: true,
      })), { status: 200 });
    }));

    applyOrgUnitsSnapshot({
      version: 1,
      updatedAt: 1,
      units: [{ id: 'ou_1', parentId: null, kind: 'department', name: 'Ops', icon: null, sortOrder: 0, headServerId: null, headSessionKey: null, identityContent: '', identityHash: '', identityRevision: 1, createdAt: 1, updatedAt: 1 }],
      bindings: [],
    });

    openMemoryCenterPanel({
      tab: 'knowledge',
      scopeType: 'project',
      scopeId: 'repo/a',
      projectKey: 'repo/a',
      orgUnitId: 'ou_1',
      serverId: 'srv_1',
    });

    const { getByTestId, findByTestId, queryByTestId } = render(
      <MemoryCenterPanel availableProjects={[{ key: 'repo/a', label: 'Repo A', serverId: 'srv_1' }]} />,
    );

    const checkboxA = await findByTestId('km-only-current-scope-checkbox') as HTMLInputElement;
    fireEvent.click(checkboxA);
    await waitFor(() => {
      expect(getByTestId('km-only-current-scope-checkbox').hasAttribute('disabled')).toBe(true);
    });

    // Switch to org_unit scope while prefs PUT #1 is still in flight -> button must be immediately interactive.
    fireEvent.click(getByTestId('km-scope-org'));
    const checkboxOrg = await findByTestId('km-only-current-scope-checkbox') as HTMLInputElement;
    await waitFor(() => {
      expect(checkboxOrg.hasAttribute('disabled')).toBe(false);
    });

    // Resolve delayed PUT #1 -> must not affect org_unit scope.
    resolvePrefs(new Response(JSON.stringify({ pref: { inheritUserMounts: false } }), { status: 200 }));
    await waitFor(() => {
      expect(getByTestId('km-only-current-scope-checkbox').hasAttribute('disabled')).toBe(false);
    });

    // Start PUT #2 on org_unit, switch back to project, then reject PUT #2 -> no stuck disable or stale error.
    fireEvent.click(getByTestId('km-only-current-scope-checkbox'));
    await waitFor(() => {
      expect(getByTestId('km-only-current-scope-checkbox').hasAttribute('disabled')).toBe(true);
    });
    fireEvent.click(getByTestId('km-scope-project'));
    const checkboxBack = await findByTestId('km-only-current-scope-checkbox') as HTMLInputElement;
    await waitFor(() => {
      expect(checkboxBack.hasAttribute('disabled')).toBe(false);
    });
    rejectPrefs(new Error('late network failure'));
    await Promise.resolve();
    expect(getByTestId('km-only-current-scope-checkbox').hasAttribute('disabled')).toBe(false);
    expect(queryByTestId('km-error-banner')).toBeNull();
  });
});
