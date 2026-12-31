/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import {
  ORG_UNIT_KINDS,
  extractSessionOrgProjectKeys,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '@shared/org-units.js';
import type { SessionInfo } from '../src/types.js';

const mockBind = vi.fn();

vi.mock('../src/org-units-api.js', () => ({
  fetchOrgUnitTreeSnapshot: vi.fn(),
  upsertOrgUnitBindingApi: (...args: unknown[]) => mockBind(...args),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import { OrgIdentitySection } from '../src/components/OrgIdentitySection.js';
import { SessionTree } from '../src/components/SessionTree.js';
import { __resetOrgUnitsStoreForTests, applyOrgUnitsSnapshot } from '../src/stores/org-units-store.js';

function makeUnit(id: string, parentId: string | null, kind: OrgUnitRecord['kind'], name: string): OrgUnitRecord {
  return {
    id,
    userId: 'u1',
    parentId,
    kind,
    name,
    icon: null,
    sortOrder: 0,
    headServerId: null,
    headSessionKey: null,
    identityContent: '',
    identityHash: '',
    identityRevision: 0,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeSession(name: string, project: string): SessionInfo {
  return {
    name,
    project,
    role: 'brain',
    agentType: 'codex-sdk',
    state: 'idle',
  };
}

describe('OrgIdentitySection & SessionTree org grouping', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetOrgUnitsStoreForTests();
    mockBind.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows 5-level org inheritance chain, allows main session bind/rebind, and shows read-only inherited notice for sub-sessions', async () => {
    const units = [
      makeUnit('g1', null, ORG_UNIT_KINDS.GROUP, 'Holding Group'),
      makeUnit('s1', 'g1', ORG_UNIT_KINDS.SUBSIDIARY, 'Sub A'),
      makeUnit('d1', 's1', ORG_UNIT_KINDS.DEPARTMENT, 'Eng'),
    ];
    const snapshot: OrgUnitTreeSnapshot = {
      version: 1,
      updatedAt: 1000,
      units,
      bindings: [
        { userId: 'u1', targetType: 'session', targetKey: 'srv_1:deck_main_brain', unitId: 'd1', updatedAt: 1000 },
      ],
    };
    applyOrgUnitsSnapshot(snapshot, { accountUserId: 'u1' });
    mockBind.mockResolvedValueOnce({
      binding: { userId: 'u1', targetType: 'session', targetKey: 'srv_1:deck_main_brain', unitId: 's1', updatedAt: 2000 },
      snapshot: { ...snapshot, version: 2, bindings: [{ userId: 'u1', targetType: 'session', targetKey: 'srv_1:deck_main_brain', unitId: 's1', updatedAt: 2000 }] },
    });

    const onOpenOrgManager = vi.fn();
    const { getByTestId } = render(
      <OrgIdentitySection
        serverId="srv_1"
        sessionName="deck_main_brain"
        projectKey="main"
        accountUserId="u1"
        onOpenOrgManager={onOpenOrgManager}
      />,
    );

    const chainText = getByTestId('org-identity-chain').textContent ?? '';
    expect(chainText).toContain('Holding Group');
    expect(chainText).toContain('Sub A');
    expect(chainText).toContain('Eng');
    expect(chainText).toContain('session.identityScope_user');
    expect(chainText).toContain('session.identityScope_project');
    expect(chainText).toContain('session.identityScope_pair');
    expect(chainText).toContain('session.identityScope_session');

    const bindSelect = getByTestId('org-identity-bind-select') as HTMLSelectElement;
    bindSelect.value = 's1';
    bindSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(mockBind).toHaveBeenCalledWith({
        targetType: 'session',
        targetKey: 'srv_1:deck_main_brain',
        unitId: 's1',
      });
    });

    fireEvent.click(getByTestId('org-identity-manage-btn'));
    expect(onOpenOrgManager).toHaveBeenCalledWith('s1');

    // Child sub-session inherits parent main session unit (read-only).
    cleanup();
    const subRender = render(
      <OrgIdentitySection
        serverId="srv_1"
        sessionName="deck_sub_worker"
        parentSession="deck_main_brain"
        projectKey="main"
        accountUserId="u1"
      />,
    );
    expect(subRender.getByTestId('org-identity-sub-readonly').textContent).toContain('orgUnits.identity.inheritedFromParent');
    expect(subRender.queryByTestId('org-identity-bind-select')).toBeNull();
  });

  it('resolves canonical-first project bindings consistently, excludes local/ keys, and prevents clearing session scope from deleting project binding', async () => {
    const CANONICAL_REPO = 'github.com/org/eng';
    // Verify shared extractor matches daemon session-identity-resolver rules exactly.
    expect(extractSessionOrgProjectKeys({
      project: 'engineering',
      contextNamespace: { projectId: CANONICAL_REPO },
    })).toEqual({
      projectKey: 'engineering',
      canonicalProjectKey: CANONICAL_REPO,
    });
    expect(extractSessionOrgProjectKeys({
      project: 'engineering',
      contextNamespace: { projectId: 'local/abc123' },
    })).toEqual({
      projectKey: 'engineering',
    });
    expect(extractSessionOrgProjectKeys({
      contextNamespace: { projectId: 'local/abc123' },
    })).toEqual({
      projectKey: 'local/abc123',
    });

    const units = [
      makeUnit('g1', null, ORG_UNIT_KINDS.GROUP, 'Holding Group'),
      makeUnit('d1', 'g1', ORG_UNIT_KINDS.DEPARTMENT, 'Eng'),
      makeUnit('d2', 'g1', ORG_UNIT_KINDS.DEPARTMENT, 'Ops'),
    ];
    applyOrgUnitsSnapshot({
      version: 1,
      updatedAt: 1000,
      units,
      bindings: [
        { userId: 'u1', targetType: 'project', targetKey: CANONICAL_REPO, unitId: 'd1', updatedAt: 1000 },
        { userId: 'u1', targetType: 'project', targetKey: 'eng-raw', unitId: 'd2', updatedAt: 1000 },
      ],
    }, { accountUserId: 'u1' });

    const { getByTestId } = render(
      <OrgIdentitySection
        serverId="srv_1"
        sessionName="deck_eng_brain"
        projectKey="eng-raw"
        canonicalProjectKey={CANONICAL_REPO}
        accountUserId="u1"
      />,
    );

    // Canonical binding wins over raw project name.
    expect(getByTestId('org-identity-chain').textContent).toContain('Eng');
    expect(getByTestId('org-identity-chain').textContent).not.toContain('Ops');

    // Default scope picks project (since project binding exists and no direct session binding exists).
    const scopeSel = getByTestId('org-identity-scope-select') as HTMLSelectElement;
    expect(scopeSel.value).toBe('project');

    // Switching to session scope shows unbound + inherited hint; selecting empty MUST NOT delete project binding!
    scopeSel.value = 'session';
    scopeSel.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(getByTestId('org-identity-inherited-hint').textContent).toContain('orgUnits.identity.inheritedFromProject');
    });
    const bindSel = getByTestId('org-identity-bind-select') as HTMLSelectElement;
    expect(bindSel.value).toBe('');
    bindSel.value = '';
    bindSel.dispatchEvent(new Event('change', { bubbles: true }));
    expect(mockBind).not.toHaveBeenCalled();

    // Switching back to project scope and clearing deletes ONLY the canonical project binding.
    mockBind.mockResolvedValueOnce({
      binding: null,
      snapshot: { version: 2, updatedAt: 2000, units, bindings: [] },
    });
    scopeSel.value = 'project';
    scopeSel.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect((getByTestId('org-identity-bind-select') as HTMLSelectElement).value).toBe('d1');
    });
    const projBindSel = getByTestId('org-identity-bind-select') as HTMLSelectElement;
    projBindSel.value = '';
    projBindSel.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => {
      expect(mockBind).toHaveBeenCalledWith({
        targetType: 'project',
        targetKey: CANONICAL_REPO,
        unitId: null,
      });
    });

    // Non-canonical local/ key must NOT override explicit project name in OrgIdentitySection or Sidebar.
    cleanup();
    applyOrgUnitsSnapshot({
      version: 3,
      updatedAt: 3000,
      units,
      bindings: [
        { userId: 'u1', targetType: 'project', targetKey: 'local/abc123', unitId: 'd2', updatedAt: 3000 },
        { userId: 'u1', targetType: 'project', targetKey: 'eng-raw', unitId: 'd1', updatedAt: 3000 },
      ],
    }, { accountUserId: 'u1' });
    const localCheck = render(
      <OrgIdentitySection
        serverId="srv_1"
        sessionName="deck_eng_brain"
        projectKey="eng-raw"
        canonicalProjectKey="local/abc123"
        accountUserId="u1"
      />,
    );
    expect(localCheck.getByTestId('org-identity-chain').textContent).toContain('Eng');
    expect(localCheck.getByTestId('org-identity-chain').textContent).not.toContain('Ops');

    // Sidebar OrgSidebarTreeView uses canonicalProjectKey first (real git repo key only).
    cleanup();
    applyOrgUnitsSnapshot({
      version: 4,
      updatedAt: 4000,
      units,
      bindings: [
        { userId: 'u1', targetType: 'project', targetKey: CANONICAL_REPO, unitId: 'd1', updatedAt: 4000 },
      ],
    });
    const sidebar = render(
      <SessionTree
        serverId="srv_1"
        sessions={[{
          ...makeSession('deck_eng_brain', 'eng-raw'),
          contextNamespace: { projectId: CANONICAL_REPO, scopeKey: CANONICAL_REPO, updatedAt: 1000 },
        } as SessionInfo]}
        subSessions={[]}
        activeSession="deck_eng_brain"
        unreadCounts={new Map()}
        onSelectSession={() => {}}
        onSelectSubSession={() => {}}
      />,
    );
    fireEvent.click(sidebar.getByTestId('session-tree-group-by-org-btn'));
    expect(sidebar.getByTestId('sidebar-org-folder-g1')).toBeTruthy();
    expect(sidebar.getByTestId('sidebar-org-folder-d1').textContent).toContain('1');
    expect(sidebar.queryByTestId('sidebar-org-ungrouped')).toBeNull();
    // Expand department folder d1 to confirm the session renders inside it via canonicalProjectKey.
    const d1Btn = sidebar.getByTestId('sidebar-org-folder-d1').querySelector('button')!;
    fireEvent.click(d1Btn);
    expect(sidebar.getByTestId('sidebar-org-folder-d1').textContent).toContain('eng-raw');
  });

  it('keeps SessionTree unchanged when 0 org units exist and toggles recursive org grouping when units exist', () => {
    const sessions = [makeSession('deck_eng_brain', 'eng'), makeSession('deck_free_brain', 'free')];

    // 0 org units -> no org buttons rendered.
    applyOrgUnitsSnapshot({ version: 1, updatedAt: 1000, units: [], bindings: [] });
    const flat = render(
      <SessionTree
        serverId="srv_1"
        sessions={sessions}
        subSessions={[]}
        activeSession="deck_eng_brain"
        unreadCounts={new Map()}
        onSelectSession={() => {}}
        onSelectSubSession={() => {}}
      />,
    );
    expect(flat.queryByTestId('session-tree-group-by-org-btn')).toBeNull();
    expect(flat.queryByTestId('sidebar-org-tree-view')).toBeNull();

    // With org units -> opt-in toggle defaults OFF, switches to grouped view + Ungrouped bucket.
    cleanup();
    applyOrgUnitsSnapshot({
      version: 2,
      updatedAt: 2000,
      units: [
        makeUnit('g1', null, ORG_UNIT_KINDS.GROUP, 'Holding Group'),
        makeUnit('d1', 'g1', ORG_UNIT_KINDS.DEPARTMENT, 'Engineering'),
      ],
      bindings: [
        { userId: 'u1', targetType: 'project', targetKey: 'eng', unitId: 'd1', updatedAt: 2000 },
      ],
    });
    const grouped = render(
      <SessionTree
        serverId="srv_1"
        sessions={sessions}
        subSessions={[]}
        activeSession="deck_eng_brain"
        unreadCounts={new Map()}
        onSelectSession={() => {}}
        onSelectSubSession={() => {}}
      />,
    );
    expect(grouped.queryByTestId('sidebar-org-tree-view')).toBeNull();
    fireEvent.click(grouped.getByTestId('session-tree-group-by-org-btn'));
    expect(grouped.getByTestId('sidebar-org-tree-view')).toBeTruthy();
    expect(grouped.getByTestId('sidebar-org-folder-g1')).toBeTruthy();
    expect(grouped.getByTestId('sidebar-org-ungrouped').textContent).toContain('free');
  });

  it('defines identical orgUnits keys across all 7 locales with zero marketing domains', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const flatten = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const out: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          out.push(...flatten(v as Record<string, unknown>, key));
        } else {
          out.push(key);
        }
      }
      return out.sort();
    };
    const readBlock = (locale: string) => {
      const raw = readFileSync(resolve(import.meta.dirname, `../src/i18n/locales/${locale}.json`), 'utf8');
      const parsed = JSON.parse(raw) as { orgUnits?: Record<string, unknown> };
      expect(parsed.orgUnits, `${locale} missing orgUnits`).toBeTruthy();
      const serialized = JSON.stringify(parsed.orgUnits);
      expect(serialized).not.toMatch(/aidesk\.(to|com\.cn|net\.cn)|aikvm\.net|imcodes\.cn|im\.codes/i);
      return flatten(parsed.orgUnits!);
    };
    const expected = readBlock('en');
    for (const locale of locales.slice(1)) {
      expect(readBlock(locale), `${locale} orgUnits key mismatch`).toEqual(expected);
    }
  });
});
