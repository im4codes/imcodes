/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import { SESSION_IDENTITY_API_PATH, SESSION_IDENTITY_SCOPES } from '@shared/session-identity.js';
import { SessionIdentityTabs } from '../src/components/SessionIdentityTabs.js';
import { SessionIdentityHistoryModal } from '../src/components/SessionIdentityHistoryModal.js';
import { computeIdentityLineDiff } from '../src/util/identity-line-diff.js';
import { ApiError, apiFetch } from '../src/api.js';
import type { SessionIdentityHistoryEntry } from '../src/api/session-identity-history.js';

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    apiFetch: vi.fn(),
  };
});

vi.mock('../src/session-identity-direct.js', () => ({
  fetchSessionIdentityProfileDirectFirst: vi.fn(),
  saveSessionIdentityProfileDirectFirst: vi.fn(),
  clearSessionIdentityProfileDirectFirst: vi.fn(),
}));

vi.mock('../src/session-identity-refresh.js', () => ({
  requestSessionIdentityRefresh: vi.fn(async () => {}),
  SessionIdentityRefreshError: class extends Error {
    code = 'timeout';
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (!params) return key;
      let out = key;
      for (const [k, v] of Object.entries(params)) {
        out += ` ${k}=${String(v)}`;
      }
      return out;
    },
  }),
}));

const apiFetchMock = vi.mocked(apiFetch);

import {
  fetchSessionIdentityProfileDirectFirst,
} from '../src/session-identity-direct.js';

const fetchProfileMock = vi.mocked(fetchSessionIdentityProfileDirectFirst);

function makeEntry(overrides: Partial<SessionIdentityHistoryEntry> = {}): SessionIdentityHistoryEntry {
  return {
    id: 1,
    scope: 'user',
    scopeKey: '',
    preview: 'Rule A',
    contentLength: 6,
    contentHash: 'hash-1',
    revision: 1,
    source: 'mcp',
    action: 'overwrite',
    changeSummary: 'Replaced rule',
    isDeleted: false,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('computeIdentityLineDiff', () => {
  it('computes minimal diff with common prefix/suffix trimmed and handles large documents', () => {
    const res = computeIdentityLineDiff('a\nb\nc\nd', 'a\nb2\nc\nd');
    expect(res.unchanged).toBe(false);
    expect(res.truncated).toBe(false);
    expect(res.lines).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'removed', text: 'b' },
      { kind: 'added', text: 'b2' },
      { kind: 'same', text: 'c' },
      { kind: 'same', text: 'd' },
    ]);

    const hugeA = Array.from({ length: 700 }, (_, i) => `line-${i}`).join('\n');
    const hugeB = Array.from({ length: 700 }, (_, i) => (i === 350 ? 'line-350-changed' : `line-${i}`)).join('\n');
    const hugeRes = computeIdentityLineDiff(hugeA, hugeB);
    expect(hugeRes.unchanged).toBe(false);
    expect(hugeRes.lines.some((l) => l.kind === 'removed' && l.text === 'line-350')).toBe(true);
    expect(hugeRes.lines.some((l) => l.kind === 'added' && l.text === 'line-350-changed')).toBe(true);
  });
});

describe('SessionIdentityHistoryModal', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    fetchProfileMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders empty placeholder when profile has 0 history entries', async () => {
    apiFetchMock.mockResolvedValueOnce({ scope: 'user', scopeKey: '', entries: [] });
    const view = render(
      <SessionIdentityHistoryModal
        scope="user"
        scopeKey=""
        serverId="srv-1"
        currentContent=""
        savedContent=""
        savedContentHash={null}
        hasUnsavedChanges={false}
        onClose={vi.fn()}
        onRestored={vi.fn()}
        onConflictRefresh={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(view.getByText('session.identityHistoryEmpty')).toBeTruthy();
    });
    expect(apiFetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`${SESSION_IDENTITY_API_PATH}/history?scope=user&scopeKey=&serverId=srv-1`),
      expect.objectContaining({ cache: 'no-store' }),
    );
  });

  it('renders 15 entries including deleted tombstone, lazy-loads selected content, shows diff, and restores oldest entry with expectedContentHash', async () => {
    const entries: SessionIdentityHistoryEntry[] = Array.from({ length: 15 }, (_, idx) => {
      const id = 15 - idx;
      return makeEntry({
        id,
        revision: id,
        source: id % 2 === 0 ? 'web' : 'mcp',
        isDeleted: id === 14,
        preview: id === 14 ? '' : `Entry ${id} preview`,
        changeSummary: id === 1 ? 'Oldest snapshot' : `Change ${id}`,
        createdAt: 1_700_000_000_000 + id * 1_000,
      });
    });

    const onRestored = vi.fn();
    apiFetchMock.mockImplementation(async (path: string, opts?: RequestInit) => {
      const url = String(path);
      if (url.includes('/restore')) {
        const body = JSON.parse(String(opts?.body)) as Record<string, unknown>;
        expect(url).toBe(`${SESSION_IDENTITY_API_PATH}/restore?serverId=srv-1`);
        expect(body).toEqual({
          scope: 'session',
          scopeKey: 'srv-1:deck_app_brain',
          historyId: 1,
          expectedContentHash: 'current-hash-99',
        });
        return {
          restored: true,
          deleted: false,
          profile: {
            scope: 'session',
            scopeKey: 'srv-1:deck_app_brain',
            content: 'Oldest content line 1\nOldest content line 2',
            contentHash: 'hash-1',
            revision: 16,
            updatedAt: 1_700_000_020_000,
            source: 'web',
          },
          previousHistoryId: 16,
          revision: 16,
          updatedAt: 1_700_000_020_000,
        };
      }
      if (url.includes('historyId=15')) {
        return { entry: { ...entries[0]!, content: 'Newest content' } };
      }
      if (url.includes('historyId=1')) {
        return { entry: { ...entries[14]!, content: 'Oldest content line 1\nOldest content line 2' } };
      }
      return { scope: 'session', scopeKey: 'srv-1:deck_app_brain', entries };
    });

    const view = render(
      <SessionIdentityHistoryModal
        scope="session"
        scopeKey="srv-1:deck_app_brain"
        serverId="srv-1"
        currentContent={'Current line 1\nCurrent line 2'}
        savedContent={'Current line 1\nCurrent line 2'}
        savedContentHash="current-hash-99"
        hasUnsavedChanges={false}
        onClose={vi.fn()}
        onRestored={onRestored}
        onConflictRefresh={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(view.getAllByRole('option')).toHaveLength(15);
    });
    expect(view.getByText('session.identityHistoryDeletedBadge')).toBeTruthy();

    // Select deleted tombstone entry (#14) and verify tombstone notice
    fireEvent.click(view.getAllByRole('option')[1]!);
    await waitFor(() => {
      expect(view.getByText('session.identityHistoryDeletedPreview')).toBeTruthy();
    });

    // Select oldest entry (#1)
    fireEvent.click(view.getAllByRole('option')[14]!);
    await waitFor(() => {
      expect(view.getByText(/Oldest content line 1/)).toBeTruthy();
    });

    // Switch to Diff tab
    fireEvent.click(view.getByRole('tab', { name: 'session.identityHistoryTabDiff' }));
    await waitFor(() => {
      expect(view.getByText('session.identityHistoryDiffLegend')).toBeTruthy();
    });

    // 1-click restore oldest entry
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' }));
    await waitFor(() => {
      expect(onRestored).toHaveBeenCalledTimes(1);
    });
    expect(view.getByText(/session\.identityHistoryRestoreSuccess/)).toBeTruthy();
  });

  it('requires inline confirmation when editor has unsaved changes and preserves draft on cancel', async () => {
    apiFetchMock.mockImplementation(async (path: string) => {
      if (String(path).includes('historyId=1')) {
        return { entry: makeEntry({ id: 1, content: 'Old rule' }) };
      }
      return { scope: 'user', scopeKey: '', entries: [makeEntry({ id: 1 })] };
    });
    const onRestored = vi.fn();
    const view = render(
      <SessionIdentityHistoryModal
        scope="user"
        scopeKey=""
        currentContent="My unsaved draft"
        savedContent="Saved rule"
        savedContentHash="saved-hash"
        hasUnsavedChanges
        onClose={vi.fn()}
        onRestored={onRestored}
        onConflictRefresh={vi.fn()}
      />,
    );

    await waitFor(() => expect(view.getAllByRole('option')).toHaveLength(1));
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' }));
    await waitFor(() => {
      expect(view.getByText('session.identityHistoryUnsavedWarning')).toBeTruthy();
    });
    expect(apiFetchMock.mock.calls.some((c) => String(c[0]).includes('/restore'))).toBe(false);

    // Cancel keeps draft untouched and does not invoke restore
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryCancel' }));
    await waitFor(() => {
      expect(view.queryByText('session.identityHistoryUnsavedWarning')).toBeNull();
    });
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('handles revision_conflict cleanly by refreshing latest history without silently overwriting', async () => {
    const onConflictRefresh = vi.fn();
    const onRestored = vi.fn();
    apiFetchMock.mockImplementation(async (path: string) => {
      const url = String(path);
      if (url.includes('/restore')) {
        throw new ApiError(409, JSON.stringify({ error: 'revision_conflict', currentContentHash: 'remote-hash-2' }));
      }
      if (url.includes('historyId=1')) {
        return { entry: makeEntry({ id: 1, content: 'Old content' }) };
      }
      return { scope: 'project', scopeKey: 'github.com/org/repo', entries: [makeEntry({ id: 1, scope: 'project', scopeKey: 'github.com/org/repo' })] };
    });

    const view = render(
      <SessionIdentityHistoryModal
        scope="project"
        scopeKey="github.com/org/repo"
        serverId="srv-1"
        currentContent="Unsaved draft"
        savedContent="Saved content"
        savedContentHash="hash-old"
        hasUnsavedChanges={false}
        onClose={vi.fn()}
        onRestored={onRestored}
        onConflictRefresh={onConflictRefresh}
      />,
    );

    await waitFor(() => expect(view.getAllByRole('option')).toHaveLength(1));
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' }));
    await waitFor(() => {
      expect(view.getByText('session.identityHistoryConflict')).toBeTruthy();
    });
    expect(onRestored).not.toHaveBeenCalled();
    expect(onConflictRefresh).toHaveBeenCalledWith('remote-hash-2');
  });

  it('shows clear offline daemon error when session history fails with daemon_offline', async () => {
    apiFetchMock.mockRejectedValueOnce(new ApiError(409, JSON.stringify({ error: 'daemon_offline' })));
    const view = render(
      <SessionIdentityHistoryModal
        scope="session"
        scopeKey="srv-1:deck_app_brain"
        serverId="srv-1"
        currentContent=""
        savedContent=""
        savedContentHash={null}
        hasUnsavedChanges={false}
        onClose={vi.fn()}
        onRestored={vi.fn()}
        onConflictRefresh={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(view.getByText('session.identityHistoryErrorOffline')).toBeTruthy();
    });
  });

  it('shows History trigger on user/project/session tabs and hides it on pair tab; passes localOnly for non-canonical project', async () => {
    fetchProfileMock.mockImplementation(async (scope, scopeKey) => {
      if (scope === SESSION_IDENTITY_SCOPES.USER) {
        return { scope: 'user', scopeKey: '', content: 'User rule', contentHash: 'u-hash', revision: 1, updatedAt: 100, source: 'web' };
      }
      if (scope === SESSION_IDENTITY_SCOPES.PROJECT) {
        return { scope: 'project', scopeKey: 'local-proj', content: 'Local proj', contentHash: 'p-hash', revision: 2, updatedAt: 200, source: 'mcp', canonicalProject: false };
      }
      if (scope === SESSION_IDENTITY_SCOPES.SESSION) {
        return { scope: 'session', scopeKey: 'srv-1:deck_app_brain', content: 'Session rule', contentHash: 's-hash', revision: 3, updatedAt: 300, source: 'mcp' };
      }
      return { scope: 'pair', scopeKey: scopeKey || 'tsk_1', content: 'Pair rule', contentHash: 'pair-hash', revision: 1, updatedAt: 400, source: 'mcp' };
    });
    apiFetchMock.mockResolvedValue({ scope: 'project', scopeKey: 'local-proj', entries: [] });

    const view = render(
      <SessionIdentityTabs
        serverId="srv-1"
        sessionName="deck_app_brain"
        projectKey="local-proj"
        pairTaskId="tsk_1"
      />,
    );

    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Session rule');
    });
    // Session tab shows history button
    expect(view.getByTestId('identity-history-btn')).toBeTruthy();

    // User tab shows history button
    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_user' }));
    expect(view.getByTestId('identity-history-btn')).toBeTruthy();

    // Pair tab MUST NOT show history button
    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_pair' }));
    expect(view.queryByTestId('identity-history-btn')).toBeNull();

    // Non-canonical Project tab passes localOnly=true and serverId=srv-1
    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_project' }));
    fireEvent.click(view.getByTestId('identity-history-btn'));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringContaining(`${SESSION_IDENTITY_API_PATH}/history?scope=project&scopeKey=local-proj&serverId=srv-1&localOnly=true`),
        expect.anything(),
      );
    });
  });
});
