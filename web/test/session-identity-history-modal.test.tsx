/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import { SESSION_IDENTITY_API_PATH, SESSION_IDENTITY_SCOPES } from '@shared/session-identity.js';
import { SESSION_IDENTITY_WS } from '@shared/session-identity-ws.js';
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
        onConflictRefresh={vi.fn(async () => null)}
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
        onConflictRefresh={vi.fn(async () => null)}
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
        onConflictRefresh={vi.fn(async () => null)}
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
    const onConflictRefresh = vi.fn(async () => ({
      content: 'Remote latest content',
      contentHash: 'remote-hash-2',
      revision: 3,
      deleted: false,
    }));
    const onRestored = vi.fn();
    apiFetchMock.mockImplementation(async (path: string) => {
      const url = String(path);
      if (url.includes('/restore')) {
        throw new ApiError(409, JSON.stringify({ error: 'revision_conflict', currentContentHash: 'remote-hash-2' }));
      }
      if (url.includes('historyId=1')) {
        return { entry: makeEntry({ id: 1, action: 'before_update', content: 'Old content' }) };
      }
      return { scope: 'project', scopeKey: 'github.com/org/repo', entries: [makeEntry({ id: 1, scope: 'project', scopeKey: 'github.com/org/repo', action: 'before_update' })] };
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
      expect(view.getByTestId('identity-history-remote-latest').textContent).toContain('Remote latest content');
    });
    expect(onRestored).not.toHaveBeenCalled();
    expect(onConflictRefresh).toHaveBeenCalledTimes(1);
    expect(view.getByText('session.identityHistoryDiffLegendRemote')).toBeTruthy();
  });

  it('preserves unsaved draft in SessionIdentityTabs on conflict, shows loaded remote content before retry, and disables retry if refresh fails', async () => {
    let remotePhase: 'initial' | 'fail' | 'remote_v2' = 'initial';
    let restoreAttempt = 0;
    const restorePayloads: Array<Record<string, unknown>> = [];

    fetchProfileMock.mockImplementation(async (scope) => {
      if (scope === SESSION_IDENTITY_SCOPES.USER) {
        if (remotePhase === 'fail') throw new Error('network down');
        if (remotePhase === 'remote_v2') {
          return {
            scope: 'user',
            scopeKey: '',
            content: 'Remote v2 authoritative rule',
            contentHash: 'remote-hash',
            revision: 2,
            updatedAt: 2_000,
            source: 'web',
          };
        }
        return {
          scope: 'user',
          scopeKey: '',
          content: 'Original v1 rule',
          contentHash: 'original-hash',
          revision: 1,
          updatedAt: 1_000,
          source: 'web',
        };
      }
      return null;
    });

    apiFetchMock.mockImplementation(async (path: string, opts?: RequestInit) => {
      const url = String(path);
      if (url.includes('/restore')) {
        restoreAttempt += 1;
        const body = JSON.parse(String(opts?.body)) as Record<string, unknown>;
        restorePayloads.push(body);
        if (restoreAttempt === 1) {
          throw new ApiError(409, JSON.stringify({ error: 'revision_conflict', currentContentHash: 'remote-hash' }));
        }
        return {
          restored: true,
          deleted: false,
          profile: {
            scope: 'user',
            scopeKey: '',
            content: 'History v1 rule',
            contentHash: 'history-v1-hash',
            revision: 3,
            updatedAt: 3_000,
            source: 'web',
          },
          previousHistoryId: 10,
          revision: 3,
          updatedAt: 3_000,
        };
      }
      if (url.includes('historyId=1')) {
        return { entry: makeEntry({ id: 1, action: 'before_update', content: 'History v1 rule' }) };
      }
      return {
        scope: 'user',
        scopeKey: '',
        entries: [makeEntry({ id: 1, action: 'before_update', preview: 'History v1 rule', changeSummary: 'Saved before update' })],
      };
    });

    const view = render(
      <SessionIdentityTabs
        serverId="srv-1"
        scopes={[SESSION_IDENTITY_SCOPES.USER]}
      />,
    );

    const textarea = await waitFor(() => view.getByLabelText('session-identity-content') as HTMLTextAreaElement);
    await waitFor(() => expect(textarea.value).toBe('Original v1 rule'));

    // User creates an unsaved local draft
    fireEvent.input(textarea, { target: { value: 'My unsaved draft' } });
    expect(textarea.value).toBe('My unsaved draft');

    // Open history modal and attempt restore (first refresh fails -> Restore must stay disabled!)
    fireEvent.click(view.getByTestId('identity-history-btn'));
    await waitFor(() => expect(view.getAllByRole('option')).toHaveLength(1));

    remotePhase = 'fail';
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' }));
    await waitFor(() => expect(view.getByText('session.identityHistoryUnsavedWarning')).toBeTruthy());
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryConfirmRestore' }));

    await waitFor(() => {
      expect(view.getByText('session.identityHistoryConflictRefreshFailed')).toBeTruthy();
      expect(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' })).toBeTruthy();
    });
    expect(restorePayloads[0]).toMatchObject({ expectedContentHash: 'original-hash' });
    const restoreBtn = view.getByRole('button', { name: 'session.identityHistoryRestoreAction' }) as HTMLButtonElement;
    expect(restoreBtn.disabled).toBe(true);
    expect(textarea.value).toBe('My unsaved draft');

    // User refreshes; remote v2 loads and is shown clearly before retry
    remotePhase = 'remote_v2';
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryRefresh' }));
    await waitFor(() => {
      expect(view.getByTestId('identity-history-remote-latest').textContent).toContain('Remote v2 authoritative rule');
      expect(view.getByText('session.identityHistoryDiffLegendRemote')).toBeTruthy();
      expect((view.getByRole('button', { name: 'session.identityHistoryRestoreAction' }) as HTMLButtonElement).disabled).toBe(false);
    });
    expect(textarea.value).toBe('My unsaved draft');

    // Closing modal preserves the unsaved draft and shows the external-update banner
    fireEvent.click(view.getAllByRole('button', { name: 'session.identityHistoryClose' })[0]!);
    await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
    expect(textarea.value).toBe('My unsaved draft');
    expect(view.getByText('session.identityRemoteUpdatedNotice')).toBeTruthy();

    // Reopen history and execute the conflict -> view remote v2 -> retry with remote-hash flow
    fireEvent.click(view.getByTestId('identity-history-btn'));
    await waitFor(() => expect(view.getAllByRole('option')).toHaveLength(1));
    remotePhase = 'remote_v2';
    restoreAttempt = 0;
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' }));
    await waitFor(() => expect(view.getByText('session.identityHistoryUnsavedWarning')).toBeTruthy());
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryConfirmRestore' }));
    await waitFor(() => {
      expect(view.getByTestId('identity-history-remote-latest').textContent).toContain('Remote v2 authoritative rule');
      expect(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' })).toBeTruthy();
    });
    expect(textarea.value).toBe('My unsaved draft');

    // Now retry inside the same modal after viewing remote v2 -> sends remote-hash
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' }));
    await waitFor(() => expect(view.getByText('session.identityHistoryUnsavedWarning')).toBeTruthy());
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryConfirmRestore' }));
    await waitFor(() => {
      expect(view.getByText(/session\.identityHistoryRestoreSuccess/)).toBeTruthy();
    });
    expect(restorePayloads[restorePayloads.length - 1]).toMatchObject({ expectedContentHash: 'remote-hash' });
  });

  it('localizes all producer history actions and falls back to generic label for unknown actions', async () => {
    const actions = [
      'before_update',
      'before_delete',
      'before_restore',
      'before_sync_apply',
      'before_cloud_sync',
      'before_cloud_delete',
      'before_collab_topology',
      'before_project_preferences',
      'future_custom_action',
    ];
    const entries = actions.map((action, idx) => makeEntry({
      id: idx + 1,
      revision: idx + 1,
      action,
      preview: `Preview ${idx + 1}`,
      changeSummary: `Summary ${idx + 1}`,
    }));
    apiFetchMock.mockImplementation(async (path: string) => {
      if (String(path).includes('historyId=')) {
        return { entry: { ...entries[0]!, content: 'Content' } };
      }
      return { scope: 'user', scopeKey: '', entries };
    });

    const view = render(
      <SessionIdentityHistoryModal
        scope="user"
        scopeKey=""
        currentContent=""
        savedContent=""
        savedContentHash={null}
        hasUnsavedChanges={false}
        onClose={vi.fn()}
        onRestored={vi.fn()}
        onConflictRefresh={vi.fn(async () => null)}
      />,
    );

    await waitFor(() => expect(view.getAllByRole('option')).toHaveLength(actions.length));
    for (const action of actions.slice(0, -1)) {
      expect(view.getByText(`session.identityHistoryAction_${action}`)).toBeTruthy();
    }
    expect(view.getByText('session.identityHistoryAction_unknown')).toBeTruthy();
    expect(view.queryByText('future_custom_action')).toBeNull();
  });

  it('keeps expectedContentHash pinned to the displayed snapshot when parent receives a second WS update on a clean editor', async () => {
    let wsHandler: ((msg: Record<string, unknown>) => void) | null = null;
    const mockWs = {
      onMessage: (fn: (msg: Record<string, unknown>) => void) => {
        wsHandler = fn;
        return () => { wsHandler = null; };
      },
      send: vi.fn(),
    };

    let serverState = {
      content: 'Remote v1',
      contentHash: 'hash-v1',
      revision: 1,
    };
    const sentHashes: Array<string | null | undefined> = [];

    fetchProfileMock.mockImplementation(async (scope) => {
      if (scope === SESSION_IDENTITY_SCOPES.USER) {
        return {
          scope: 'user',
          scopeKey: '',
          content: serverState.content,
          contentHash: serverState.contentHash,
          revision: serverState.revision,
          updatedAt: serverState.revision * 1_000,
          source: 'web',
        };
      }
      return null;
    });

    apiFetchMock.mockImplementation(async (path: string, opts?: RequestInit) => {
      const url = String(path);
      if (url.includes('/restore')) {
        const body = JSON.parse(String(opts?.body)) as { expectedContentHash?: string | null };
        sentHashes.push(body.expectedContentHash);
        if (body.expectedContentHash !== serverState.contentHash) {
          throw new ApiError(409, JSON.stringify({ error: 'revision_conflict', currentContentHash: serverState.contentHash }));
        }
        return {
          restored: true,
          deleted: false,
          profile: {
            scope: 'user',
            scopeKey: '',
            content: 'History v1',
            contentHash: 'hash-history-v1',
            revision: serverState.revision + 1,
            updatedAt: 9_000,
            source: 'web',
          },
          previousHistoryId: 99,
          revision: serverState.revision + 1,
          updatedAt: 9_000,
        };
      }
      if (url.includes('historyId=1')) {
        return { entry: makeEntry({ id: 1, action: 'before_update', content: 'History v1' }) };
      }
      return {
        scope: 'user',
        scopeKey: '',
        entries: [makeEntry({ id: 1, action: 'before_update', preview: 'History v1', changeSummary: 'Initial snapshot' })],
      };
    });

    const view = render(
      <SessionIdentityTabs
        serverId="srv-1"
        ws={mockWs as never}
        scopes={[SESSION_IDENTITY_SCOPES.USER]}
      />,
    );

    const textarea = await waitFor(() => view.getByLabelText('session-identity-content') as HTMLTextAreaElement);
    await waitFor(() => expect(textarea.value).toBe('Remote v1'));

    // Open history modal while clean editor holds v1 (hash-v1)
    fireEvent.click(view.getByTestId('identity-history-btn'));
    await waitFor(() => expect(view.getAllByRole('option')).toHaveLength(1));

    // Peer saves v2 before first restore -> restore conflicts and modal displays v2
    serverState = { content: 'Remote v2', contentHash: 'hash-v2', revision: 2 };
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' }));
    await waitFor(() => {
      expect(view.getByTestId('identity-history-remote-latest').textContent).toContain('Remote v2');
      expect(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' })).toBeTruthy();
    });
    expect(sentHashes).toEqual(['hash-v1']);

    // Peer saves v3 and WS refreshes the clean parent editor while the modal stays open displaying v2
    serverState = { content: 'Remote v3', contentHash: 'hash-v3', revision: 3 };
    wsHandler?.({
      type: SESSION_IDENTITY_WS.CHANGED,
      scope: SESSION_IDENTITY_SCOPES.USER,
      scopeKey: '',
      revision: 3,
      updatedAt: 3_000,
    });
    await waitFor(() => expect(textarea.value).toBe('Remote v3'));

    // Modal STILL displays v2, so retry MUST send hash-v2 (NOT hash-v3), triggering a new conflict to display v3
    expect(view.getByTestId('identity-history-remote-latest').textContent).toContain('Remote v2');
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' }));
    await waitFor(() => {
      expect(view.getByTestId('identity-history-remote-latest').textContent).toContain('Remote v3');
      expect(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' })).toBeTruthy();
    });
    expect(sentHashes).toEqual(['hash-v1', 'hash-v2']);

    // Now that v3 is actually shown in the modal, retry sends hash-v3 and succeeds
    fireEvent.click(view.getByRole('button', { name: 'session.identityHistoryRestoreAction' }));
    await waitFor(() => {
      expect(view.getByText(/session\.identityHistoryRestoreSuccess/)).toBeTruthy();
    });
    expect(sentHashes).toEqual(['hash-v1', 'hash-v2', 'hash-v3']);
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
        onConflictRefresh={vi.fn(async () => null)}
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
