/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import {
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_SESSION_MAX_CHARS,
  sessionIdentityContentError,
  sessionIdentityMaxChars,
  type SessionIdentityScope,
} from '@shared/session-identity.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}|${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('../../src/api.js', () => ({
  fetchSessionIdentityProfile: vi.fn(async () => null),
  saveSessionIdentityProfile: vi.fn(),
  clearSessionIdentityProfile: vi.fn(),
}));
vi.mock('../../src/session-identity-refresh.js', () => ({ requestSessionIdentityRefresh: vi.fn() }));
vi.mock('../../src/components/file-browser-lazy.js', () => ({ FileBrowser: () => null }));

import { SESSION_IDENTITY_WS, type SessionIdentityChangedMessage } from '@shared/session-identity-ws.js';
import type { ServerMessage, WsClient } from '../../src/ws-client.js';
import {
  LOCAL_PROJECT_RECHECK_INTERVAL_MS,
  SessionIdentityTabs,
} from '../../src/components/SessionIdentityTabs.js';
import {
  clearSessionIdentityProfile,
  fetchSessionIdentityProfile,
  saveSessionIdentityProfile,
} from '../../src/api.js';

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.mocked(fetchSessionIdentityProfile).mockReset();
  vi.mocked(saveSessionIdentityProfile).mockReset();
  vi.mocked(clearSessionIdentityProfile).mockReset();
});

function renderPending(content: string) {
  return render(h(SessionIdentityTabs, { serverId: 'srv', pendingSessionIdentity: content }));
}

describe('SessionIdentityTabs session limit', () => {
  it('shows the raised limit and no error at exactly the session limit', async () => {
    const { container } = renderPending('😀'.repeat(SESSION_IDENTITY_SESSION_MAX_CHARS));
    await waitFor(() => expect(container.textContent).toContain('session.identityCharacterCount'));
    expect(container.textContent).toContain(`"limit":${SESSION_IDENTITY_SESSION_MAX_CHARS}`);
    expect(container.textContent).toContain(`"count":${SESSION_IDENTITY_SESSION_MAX_CHARS}`);
    expect(container.textContent).not.toContain('session.identityTooLargeScoped');
  });

  it('accepts limit-1 without an error', async () => {
    const { container } = renderPending('😀'.repeat(SESSION_IDENTITY_SESSION_MAX_CHARS - 1));
    await waitFor(() => expect(container.textContent).toContain('session.identityCharacterCount'));
    expect(container.textContent).not.toContain('session.identityTooLargeScoped');
  });

  it('reports the scoped limit one code point over it', async () => {
    const { container } = renderPending('😀'.repeat(SESSION_IDENTITY_SESSION_MAX_CHARS + 1));
    await waitFor(() => expect(container.textContent).toContain('session.identityTooLargeScoped'));
    expect(container.textContent).toContain(`session.identityTooLargeScoped|{"limit":${SESSION_IDENTITY_SESSION_MAX_CHARS}}`);
  });
});

/** The counter text `session.identityCharacterCount|{"count":N,"limit":L}` rendered by the panel. */
function displayed(container: HTMLElement): { count: number; limit: number } {
  const match = /session\.identityCharacterCount\|(\{[^}]*\})/.exec(container.textContent ?? '');
  if (!match) throw new Error('character counter not rendered');
  return JSON.parse(match[1]!) as { count: number; limit: number };
}

/** Render the panel with `content` in `scope` (loaded profile for user/project, pending draft for session). */
async function renderScope(scope: SessionIdentityScope, content: string) {
  vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (requested) => (
    requested === scope ? { scope, scopeKey: scope === 'pair' ? 'task-test' : '', content, revision: 1, updatedAt: 0 } as never : null
  ));
  const view = render(h(SessionIdentityTabs, {
    serverId: 'srv',
    projectKey: 'github.com/acme/repo',
    pairTaskId: 'task-test',
    ...(scope === SESSION_IDENTITY_SCOPES.SESSION ? { pendingSessionIdentity: content } : {}),
  }));
  if (scope !== SESSION_IDENTITY_SCOPES.SESSION) {
    fireEvent.click(view.getByRole('tab', { name: `session.identityScope_${scope}` }));
  }
  await waitFor(() => expect(view.container.textContent).toContain(`"limit":${sessionIdentityMaxChars(scope)}`));
  await waitFor(() => expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe(content));
  return view;
}

describe('SessionIdentityTabs counts in the authoritative unit (NFC + trim code points) for every scope', () => {
  const decomposed = (n: number) => 'e\u0301'.repeat(n); // NFC composes each pair into one code point (é)
  const padded = (n: number) => ` \n\t${'a'.repeat(n)}\n  `;
  const cases: Array<[string, (limit: number) => string, number, boolean]> = [
    ['NFC-decomposed content at the limit', (limit) => decomposed(limit), 0, false],
    ['NFC-decomposed content one over the limit', (limit) => decomposed(limit + 1), 1, true],
    ['content at the limit with surrounding whitespace', (limit) => padded(limit), 0, false],
    ['content one over the limit with surrounding whitespace', (limit) => padded(limit + 1), 1, true],
  ];
  for (const scope of [SESSION_IDENTITY_SCOPES.USER, SESSION_IDENTITY_SCOPES.PROJECT, SESSION_IDENTITY_SCOPES.PAIR, SESSION_IDENTITY_SCOPES.SESSION]) {
    for (const [label, build, over, tooLarge] of cases) {
      it(`${scope}: ${label}`, async () => {
        const limit = sessionIdentityMaxChars(scope);
        const content = build(limit);
        // The raw string is far longer than the authoritative length; a raw counter would disagree.
        expect(Array.from(content).length).toBeGreaterThan(limit + over);
        const { container } = await renderScope(scope, content);

        expect(displayed(container)).toEqual({ count: limit + over, limit });
        // The displayed count and the gate agree: over the displayed limit <=> the gate rejects.
        expect(sessionIdentityContentError(content, scope) !== null).toBe(tooLarge);
        expect(displayed(container).count > limit).toBe(tooLarge);
        expect(container.textContent?.includes('session.identityTooLargeScoped')).toBe(tooLarge);
      });
    }
  }
});

describe('SessionIdentityTabs in shared sessions without pre-known projectKey', () => {
  it('loads all 4 scopes and allows persistence for project scope via sessionName', async () => {
    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope) => {
      if (scope === 'project') {
        return { scope: 'project', scopeKey: 'canonical-proj-key', content: 'Shared project prompt', revision: 1, updatedAt: 1234 } as never;
      }
      if (scope === 'user') {
        return { scope: 'user', scopeKey: '', content: 'Owner user prompt', revision: 1, updatedAt: 1234 } as never;
      }
      return null;
    });

    const view = render(h(SessionIdentityTabs, {
      serverId: 'srv',
      sessionName: 'deck_shared_sub_123',
      // projectKey intentionally omitted
    }));

    // Verify all 4 identity scopes are visible in UI
    expect(view.getByRole('tab', { name: 'session.identityScope_user' })).toBeTruthy();
    expect(view.getByRole('tab', { name: 'session.identityScope_project' })).toBeTruthy();
    expect(view.getByRole('tab', { name: 'session.identityScope_pair' })).toBeTruthy();
    expect(view.getByRole('tab', { name: 'session.identityScope_session' })).toBeTruthy();

    // Switch to project scope
    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_project' }));

    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Shared project prompt');
    });

    // The Apply button text is rendered (not "Save after create")
    const applyButton = view.getByText('session.identityApply') as HTMLButtonElement;
    expect(applyButton).toBeTruthy();

    // Modify content -> Apply button becomes active
    const textarea = view.getByLabelText('session-identity-content') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'Updated shared project prompt' } });
    expect(applyButton.disabled).toBe(false);

    // Switch to user scope -> loads user prompt
    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_user' }));
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Owner user prompt');
    });
  });

  it('automatically shows active pair task and identity without requiring manual task input', async () => {
    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope) => {
      if (scope === 'pair') {
        return {
          scope: 'pair',
          scopeKey: 'task-pair-auto-456',
          content: '',
          revision: 0,
          updatedAt: 0,
        } as never;
      }
      return null;
    });

    const view = render(h(SessionIdentityTabs, {
      serverId: 'srv',
      sessionName: 'deck_sub_pair_auto_456',
    }));

    // Switch to pair scope
    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_pair' }));

    // Should display the active task ID directly
    await waitFor(() => {
      expect(view.getByText('task-pair-auto-456')).toBeTruthy();
      expect(view.getByText('session.identityPairTask:')).toBeTruthy();
    });

    // Manual input box should NOT be rendered when active task is resolved
    expect(view.queryByLabelText('session-identity-pair-task-id')).toBeNull();

    // Click Switch Task to go into manual mode
    fireEvent.click(view.getByText('session.identityPairSwitchTask'));

    // Now the manual input box and reset button should appear
    expect(view.getByLabelText('session-identity-pair-task-id')).toBeTruthy();
    expect(view.getByText('session.identityPairResetTask')).toBeTruthy();

    // Click reset to active task
    fireEvent.click(view.getByText('session.identityPairResetTask'));

    // It should switch back to active task mode
    await waitFor(() => {
      expect(view.getByText('task-pair-auto-456')).toBeTruthy();
      expect(view.queryByLabelText('session-identity-pair-task-id')).toBeNull();
    });
  });

  it('supports switching between synced project identity and machine-local override mode', async () => {
    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope, _key, _ctx, localOnly) => {
      if (scope === 'project' && localOnly) {
        return {
          scope: 'project',
          scopeKey: 'local:srv:github.com/im4codes/imcodes',
          content: 'Machine-specific override rule',
          revision: 2,
          updatedAt: 20,
        } as never;
      }
      if (scope === 'project') {
        return {
          scope: 'project',
          scopeKey: 'github.com/im4codes/imcodes',
          content: 'Cross-device synced project rule',
          revision: 5,
          updatedAt: 50,
        } as never;
      }
      return null;
    });
    vi.mocked(saveSessionIdentityProfile).mockResolvedValue({
      scope: 'project',
      scopeKey: 'local:srv:github.com/im4codes/imcodes',
      content: 'Updated machine-specific override rule',
      contentHash: 'h-local',
      revision: 3,
      updatedAt: 60,
      source: 'web',
    } as never);

    const view = render(h(SessionIdentityTabs, {
      serverId: 'srv',
      sessionName: 'deck_imcodes_brain',
      projectKey: 'github.com/im4codes/imcodes',
    }));

    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_project' }));

    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value)
        .toBe('Cross-device synced project rule');
    });
    // Local override active badge is visible because background local probe returned content
    await waitFor(() => {
      expect(view.getByText('session.identityProjectLocalActiveBadge')).toBeTruthy();
    });

    fireEvent.click(view.getByText('session.identityProjectModeLocal'));
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value)
        .toBe('Machine-specific override rule');
      expect(view.getByText('session.identityHelp_project_local')).toBeTruthy();
    });

    const textarea = view.getByLabelText('session-identity-content') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'Updated machine-specific override rule' } });
    fireEvent.click(view.getByText('session.identityApply'));

    await waitFor(() => {
      expect(saveSessionIdentityProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'project',
          scopeKey: 'github.com/im4codes/imcodes',
          content: 'Updated machine-specific override rule',
          localOnly: true,
        }),
        expect.objectContaining({ serverId: 'srv' }),
      );
    });
  });

  it('shows single non-canonical local project editor for tmp projects and never mixes cloud/local modes or passes localOnly=true', async () => {
    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope, _key, _ctx, localOnly) => {
      if (localOnly) throw new Error('must not fetch localOnly for non-canonical project');
      if (scope === 'project') {
        return {
          scope: 'project',
          scopeKey: 'tmp',
          content: 'Only tmp machine identity',
          contentHash: 'h-tmp',
          revision: 1,
          updatedAt: 10,
          source: 'mcp',
          canonicalProject: false,
        } as never;
      }
      return null;
    });
    vi.mocked(clearSessionIdentityProfile).mockResolvedValue(true);

    const view = render(h(SessionIdentityTabs, {
      serverId: 'srv',
      sessionName: 'deck_tmp_brain',
    }));

    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_project' }));

    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value)
        .toBe('Only tmp machine identity');
      expect(view.getByText('session.identityHelp_project_noncanonical')).toBeTruthy();
    });

    expect(view.queryByText('session.identityProjectModeCloud')).toBeNull();
    expect(view.queryByText('session.identityProjectModeLocal')).toBeNull();
    expect(vi.mocked(fetchSessionIdentityProfile).mock.calls.every((call) => call[3] !== true)).toBe(true);

    // Clearing + applying removes the single non-canonical row directly without localOnly=true
    fireEvent.click(view.getByText('session.identityClear'));
    fireEvent.click(view.getByText('session.identityApply'));
    await waitFor(() => {
      expect(clearSessionIdentityProfile).toHaveBeenCalledWith(
        'project',
        'tmp',
        expect.objectContaining({ serverId: 'srv', sessionName: 'deck_tmp_brain' }),
      );
      expect(vi.mocked(clearSessionIdentityProfile).mock.calls[0]?.[3]).toBeUndefined();
    });
  });

  it('auto-refreshes clean drafts across scopes on SESSION_IDENTITY_WS.CHANGED and rejects out-of-order stale responses', async () => {
    const handlers = new Set<(msg: ServerMessage) => void>();
    const mockWs = {
      onMessage: (fn: (msg: ServerMessage) => void) => {
        handlers.add(fn);
        return () => { handlers.delete(fn); };
      },
    } as unknown as WsClient;
    const emitChanged = (payload: Omit<SessionIdentityChangedMessage, 'type'>) => {
      const msg: SessionIdentityChangedMessage = { type: SESSION_IDENTITY_WS.CHANGED, ...payload };
      for (const fn of handlers) fn(msg);
    };

    let projVersion = 1;
    let userVersion = 1;
    let localProjVersion = 1;
    let pairVersion = 1;
    let sessVersion = 1;

    let holdSlowProjectResolve: ((v: unknown) => void) | null = null;
    let holdFirstProjectRefresh = false;

    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope, key, _ctx, localOnly) => {
      if (scope === 'project' && localOnly) {
        return {
          scope: 'project',
          scopeKey: 'local:srv:github.com/im4codes/imcodes',
          content: `Local v${localProjVersion}`,
          revision: localProjVersion,
          updatedAt: localProjVersion,
        } as never;
      }
      if (scope === 'project') {
        if (holdFirstProjectRefresh) {
          holdFirstProjectRefresh = false;
          return await new Promise((resolve) => { holdSlowProjectResolve = resolve as (v: unknown) => void; }) as never;
        }
        return {
          scope: 'project',
          scopeKey: key || 'github.com/im4codes/imcodes',
          content: `Project v${projVersion}`,
          revision: projVersion,
          updatedAt: projVersion,
          canonicalProject: true,
        } as never;
      }
      if (scope === 'user') {
        return { scope: 'user', scopeKey: '', content: `User v${userVersion}`, revision: userVersion, updatedAt: userVersion } as never;
      }
      if (scope === 'pair') {
        return { scope: 'pair', scopeKey: key || 'tsk_live', content: `Pair v${pairVersion}`, revision: pairVersion, updatedAt: pairVersion } as never;
      }
      return { scope: 'session', scopeKey: key || 'srv:deck_imcodes_brain', content: `Session v${sessVersion}`, revision: sessVersion, updatedAt: sessVersion } as never;
    });

    const view = render(h(SessionIdentityTabs, {
      serverId: 'srv',
      sessionName: 'deck_imcodes_brain',
      projectKey: 'github.com/im4codes/imcodes',
      pairTaskId: 'tsk_live',
      ws: mockWs,
    }));

    // Initial active tab is session
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Session v1');
    });

    // Unrelated scopeKey event must be ignored (no refresh triggered)
    const callsBeforeIgnore = vi.mocked(fetchSessionIdentityProfile).mock.calls.length;
    emitChanged({ scope: 'project', scopeKey: 'github.com/other/repo', updatedAt: 10, source: 'mcp' });
    emitChanged({ scope: 'session', scopeKey: 'srv:other_session', updatedAt: 10, source: 'mcp' });
    expect(vi.mocked(fetchSessionIdentityProfile).mock.calls.length).toBe(callsBeforeIgnore);

    // Update user & pair & session cleanly while session tab is open
    userVersion = 2;
    pairVersion = 2;
    sessVersion = 2;
    emitChanged({ scope: 'session', scopeKey: 'srv:deck_imcodes_brain', updatedAt: 20, source: 'mcp' });
    emitChanged({ scope: 'user', scopeKey: '', updatedAt: 21, source: 'mcp' });
    emitChanged({ scope: 'pair', scopeKey: 'tsk_live', updatedAt: 22, source: 'mcp' });

    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Session v2');
    });

    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_user' }));
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('User v2');
    });

    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_pair' }));
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Pair v2');
    });

    // Out-of-order fetch guard on project scope: slow v2 arrives AFTER fast v3
    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_project' }));
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Project v1');
    });
    holdFirstProjectRefresh = true;
    projVersion = 2;
    emitChanged({ scope: 'project', scopeKey: 'github.com/im4codes/imcodes', updatedAt: 30, source: 'mcp' });
    await waitFor(() => expect(holdSlowProjectResolve).not.toBeNull());

    projVersion = 3;
    emitChanged({ scope: 'project', scopeKey: 'github.com/im4codes/imcodes', updatedAt: 31, source: 'mcp' });
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Project v3');
    });

    // Now resolve the stale slow v2 response -> MUST NOT revert v3!
    holdSlowProjectResolve!({
      scope: 'project',
      scopeKey: 'github.com/im4codes/imcodes',
      content: 'Project v2 STALE',
      revision: 2,
      updatedAt: 30,
      canonicalProject: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Project v3');

    // Local override slot auto-refresh
    fireEvent.click(view.getByText('session.identityProjectModeLocal'));
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Local v1');
    });
    localProjVersion = 2;
    emitChanged({ scope: 'project', scopeKey: 'local:srv:github.com/im4codes/imcodes', localOverride: true, updatedAt: 40, source: 'web' });
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Local v2');
    });
  });

  it('preserves dirty unsaved edits and shows remote update banner until user clicks Refresh', async () => {
    const handlers = new Set<(msg: ServerMessage) => void>();
    const mockWs = {
      onMessage: (fn: (msg: ServerMessage) => void) => {
        handlers.add(fn);
        return () => { handlers.delete(fn); };
      },
    } as unknown as WsClient;
    const emitChanged = (payload: Omit<SessionIdentityChangedMessage, 'type'>) => {
      const msg: SessionIdentityChangedMessage = { type: SESSION_IDENTITY_WS.CHANGED, ...payload };
      for (const fn of handlers) fn(msg);
    };

    let projVersion = 1;
    let holdInFlightProjectResolve: ((v: unknown) => void) | null = null;
    let holdNextProjectFetch = false;

    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope, key) => {
      if (scope === 'project') {
        if (holdNextProjectFetch) {
          holdNextProjectFetch = false;
          return await new Promise((resolve) => { holdInFlightProjectResolve = resolve as (v: unknown) => void; }) as never;
        }
        return {
          scope: 'project',
          scopeKey: key || 'github.com/im4codes/imcodes',
          content: `Remote v${projVersion}`,
          revision: projVersion,
          updatedAt: projVersion,
          canonicalProject: true,
        } as never;
      }
      return null;
    });

    const view = render(h(SessionIdentityTabs, {
      serverId: 'srv',
      sessionName: 'deck_imcodes_brain',
      projectKey: 'github.com/im4codes/imcodes',
      ws: mockWs,
    }));

    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_project' }));
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Remote v1');
    });

    // User makes unsaved edit -> incoming CHANGED must NOT overwrite, must show banner
    const textarea = view.getByLabelText('session-identity-content') as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: 'Unsaved user draft' } });
    projVersion = 2;
    emitChanged({ scope: 'project', scopeKey: 'github.com/im4codes/imcodes', updatedAt: 50, source: 'mcp' });

    await waitFor(() => {
      expect(view.getByText('session.identityRemoteUpdatedNotice')).toBeTruthy();
      expect(view.getByText('session.identityRemoteRefreshAction')).toBeTruthy();
    });
    expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Unsaved user draft');

    // Clicking Refresh explicitly loads Remote v2 and dismisses banner
    fireEvent.click(view.getByText('session.identityRemoteRefreshAction'));
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Remote v2');
      expect(view.queryByText('session.identityRemoteUpdatedNotice')).toBeNull();
    });

    // Race case: auto-refresh starts while clean, user types BEFORE fetch resolves -> must NOT overwrite dirty edit
    holdNextProjectFetch = true;
    emitChanged({ scope: 'project', scopeKey: 'github.com/im4codes/imcodes', updatedAt: 51, source: 'mcp' });
    await waitFor(() => expect(holdInFlightProjectResolve).not.toBeNull());

    fireEvent.input(view.getByLabelText('session-identity-content') as HTMLTextAreaElement, {
      target: { value: 'Typed during in-flight refresh' },
    });
    holdInFlightProjectResolve!({
      scope: 'project',
      scopeKey: 'github.com/im4codes/imcodes',
      content: 'Remote v3',
      revision: 3,
      updatedAt: 51,
      canonicalProject: true,
    });

    await waitFor(() => {
      expect(view.getByText('session.identityRemoteUpdatedNotice')).toBeTruthy();
    });
    expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Typed during in-flight refresh');
  });

  it('auto-rechecks visible local project override and tmp project after MCP set/clear without CHANGED, and resolves slow initial reads after mid-flight CHANGED', async () => {
    vi.useFakeTimers();

    // 1. Visible local override (`project_local`) + MCP set & clear without any WS CHANGED event
    let localVal: string | null = 'Local initial';
    let localRev = 1;
    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope, key, _ctx, localOnly) => {
      if (scope === 'project' && localOnly) {
        return localVal
          ? { scope: 'project', scopeKey: `local:srv:${key}`, content: localVal, revision: localRev, updatedAt: localRev } as never
          : null;
      }
      if (scope === 'project') {
        return { scope: 'project', scopeKey: key || 'github.com/im4codes/imcodes', content: 'Cloud', revision: 1, updatedAt: 1, canonicalProject: true } as never;
      }
      return null;
    });

    const view = render(h(SessionIdentityTabs, {
      serverId: 'srv',
      sessionName: 'deck_imcodes_brain',
      projectKey: 'github.com/im4codes/imcodes',
    }));
    await vi.waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).disabled).toBe(false);
    });

    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_project' }));
    await vi.waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Cloud');
    });
    fireEvent.click(view.getByText('session.identityProjectModeLocal'));
    await vi.waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Local initial');
    });

    // MCP updates local override directly on daemon (no CHANGED broadcast)
    localVal = 'Local MCP updated';
    localRev = 2;
    await vi.advanceTimersByTimeAsync(LOCAL_PROJECT_RECHECK_INTERVAL_MS);
    await vi.waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Local MCP updated');
    });

    // MCP clears local override directly on daemon (no CHANGED broadcast)
    localVal = null;
    localRev = 0;
    await vi.advanceTimersByTimeAsync(LOCAL_PROJECT_RECHECK_INTERVAL_MS);
    await vi.waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('');
    });
    cleanup();
    vi.useRealTimers();

    // 2. Slow initial project_local read + mid-flight CHANGED arrives before initial read resolves
    const handlers = new Set<(msg: ServerMessage) => void>();
    const mockWs = {
      onMessage: (fn: (msg: ServerMessage) => void) => {
        handlers.add(fn);
        return () => { handlers.delete(fn); };
      },
    } as unknown as WsClient;
    let resolveSlowLocalInit: ((v: unknown) => void) | null = null;
    let localAttempt = 0;
    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope, key, _ctx, localOnly) => {
      if (scope === 'project' && localOnly) {
        localAttempt += 1;
        if (localAttempt === 1) {
          return await new Promise((resolve) => { resolveSlowLocalInit = resolve as (v: unknown) => void; }) as never;
        }
        return { scope: 'project', scopeKey: `local:srv:${key}`, content: 'Fresh post-CHANGED local', revision: 2, updatedAt: 20 } as never;
      }
      if (scope === 'project') {
        return { scope: 'project', scopeKey: key || 'github.com/im4codes/imcodes', content: 'Cloud', revision: 1, updatedAt: 1, canonicalProject: true } as never;
      }
      return null;
    });

    const view2 = render(h(SessionIdentityTabs, {
      serverId: 'srv',
      sessionName: 'deck_imcodes_brain',
      projectKey: 'github.com/im4codes/imcodes',
      ws: mockWs,
    }));
    fireEvent.click(view2.getByRole('tab', { name: 'session.identityScope_project' }));
    await waitFor(() => expect(resolveSlowLocalInit).not.toBeNull());

    // Emit CHANGED while slow initial project_local read is STILL pending
    for (const fn of handlers) {
      fn({
        type: SESSION_IDENTITY_WS.CHANGED,
        scope: 'project',
        scopeKey: 'local:srv:github.com/im4codes/imcodes',
        localOverride: true,
        updatedAt: 20,
        source: 'web',
      });
    }
    resolveSlowLocalInit!({
      scope: 'project',
      scopeKey: 'local:srv:github.com/im4codes/imcodes',
      content: 'STALE local initial',
      revision: 1,
      updatedAt: 10,
    });
    fireEvent.click(view2.getByText('session.identityProjectModeLocal'));
    await waitFor(() => {
      expect((view2.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Fresh post-CHANGED local');
    });
  });

  it('never lets forced Refresh, stale auto-refresh, or pair manual loads overwrite later edits, saves, or newer events', async () => {
    const handlers = new Set<(msg: ServerMessage) => void>();
    const mockWs = {
      onMessage: (fn: (msg: ServerMessage) => void) => {
        handlers.add(fn);
        return () => { handlers.delete(fn); };
      },
    } as unknown as WsClient;
    const emitChanged = (payload: Omit<SessionIdentityChangedMessage, 'type'>) => {
      const msg: SessionIdentityChangedMessage = { type: SESSION_IDENTITY_WS.CHANGED, ...payload };
      for (const fn of handlers) fn(msg);
    };

    const sessionResolvers: Array<(v: unknown) => void> = [];
    let holdSessionFetch = false;
    let sessionValue = 'remote1';
    let sessionRev = 1;

    const pairResolvers: Record<string, (v: unknown) => void> = {};

    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope, key) => {
      if (scope === 'session') {
        if (holdSessionFetch) {
          return await new Promise((resolve) => { sessionResolvers.push(resolve as (v: unknown) => void); }) as never;
        }
        return { scope: 'session', scopeKey: key, content: sessionValue, revision: sessionRev, updatedAt: sessionRev } as never;
      }
      if (scope === 'pair' && key && (key === 'tsk_slow' || key === 'tsk_fast')) {
        return await new Promise((resolve) => { pairResolvers[key] = resolve as (v: unknown) => void; }) as never;
      }
      return null;
    });
    vi.mocked(saveSessionIdentityProfile).mockImplementation(async (input) => ({
      scope: input.scope,
      scopeKey: input.scopeKey,
      content: input.content,
      contentHash: 'h-save',
      revision: 10,
      updatedAt: 100,
      source: 'web',
    } as never));

    const view = render(h(SessionIdentityTabs, {
      serverId: 'srv',
      sessionName: 'deck_imcodes_brain',
      ws: mockWs,
    }));
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('remote1');
    });

    // 1. Edit dirty -> CHANGED -> click Refresh (GET suspended) -> user types 'edit after click' -> resolve remote2 -> MUST keep 'edit after click'!
    fireEvent.input(view.getByLabelText('session-identity-content') as HTMLTextAreaElement, { target: { value: 'dirty1' } });
    sessionValue = 'remote2';
    sessionRev = 2;
    emitChanged({ scope: 'session', scopeKey: 'srv:deck_imcodes_brain', updatedAt: 2, source: 'mcp' });
    await waitFor(() => expect(view.getByText('session.identityRemoteRefreshAction')).toBeTruthy());

    holdSessionFetch = true;
    fireEvent.click(view.getByText('session.identityRemoteRefreshAction'));
    await waitFor(() => expect(sessionResolvers.length).toBe(1));

    // User types AFTER clicking Refresh
    fireEvent.input(view.getByLabelText('session-identity-content') as HTMLTextAreaElement, { target: { value: 'edit after click' } });
    sessionResolvers.shift()!({ scope: 'session', scopeKey: 'srv:deck_imcodes_brain', content: 'remote2', revision: 2, updatedAt: 2 });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('edit after click');
    expect(view.getByText('session.identityRemoteUpdatedNotice')).toBeTruthy();

    // 2. Refresh in-flight + newer CHANGED arrives BEFORE first Refresh returns (without typing) -> resolves to latest remote3!
    holdSessionFetch = true;
    fireEvent.click(view.getByText('session.identityRemoteRefreshAction'));
    await waitFor(() => expect(sessionResolvers.length).toBe(1));
    const refreshReq1 = sessionResolvers.shift()!;

    sessionValue = 'remote3';
    sessionRev = 3;
    emitChanged({ scope: 'session', scopeKey: 'srv:deck_imcodes_brain', updatedAt: 3, source: 'mcp' });
    await waitFor(() => expect(sessionResolvers.length).toBe(1));
    const refreshReq2 = sessionResolvers.shift()!;

    // Resolve stale req1 first, then req2 -> remote3 wins and banner clears
    refreshReq1({ scope: 'session', scopeKey: 'srv:deck_imcodes_brain', content: 'remote2', revision: 2, updatedAt: 2 });
    refreshReq2({ scope: 'session', scopeKey: 'srv:deck_imcodes_brain', content: 'remote3', revision: 3, updatedAt: 3 });
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('remote3');
      expect(view.queryByText('session.identityRemoteUpdatedNotice')).toBeNull();
    });

    // 3. Auto-GET A suspended -> user types & saves B (now clean) -> stale GET A returns -> B MUST stay intact!
    holdSessionFetch = true;
    emitChanged({ scope: 'session', scopeKey: 'srv:deck_imcodes_brain', updatedAt: 4, source: 'mcp' });
    await waitFor(() => expect(sessionResolvers.length).toBe(1));
    const staleAutoGetA = sessionResolvers.shift()!;

    fireEvent.input(view.getByLabelText('session-identity-content') as HTMLTextAreaElement, { target: { value: 'Saved B' } });
    holdSessionFetch = false;
    fireEvent.click(view.getByText('session.identityApply'));
    await waitFor(() => expect(saveSessionIdentityProfile).toHaveBeenCalled());

    staleAutoGetA({ scope: 'session', scopeKey: 'srv:deck_imcodes_brain', content: 'Stale A', revision: 4, updatedAt: 4 });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Saved B');

    // 4. Pair manual load sequencing: slow tsk_slow overridden by fast tsk_fast -> late tsk_slow must NOT overwrite tsk_fast
    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_pair' }));
    await waitFor(() => expect(view.getByLabelText('session-identity-pair-task-id')).toBeTruthy());

    fireEvent.input(view.getByLabelText('session-identity-pair-task-id'), { target: { value: 'tsk_slow' } });
    fireEvent.click(view.getByText('session.identityPairLoadTask'));
    await waitFor(() => expect(pairResolvers['tsk_slow']).toBeDefined());

    fireEvent.input(view.getByLabelText('session-identity-pair-task-id'), { target: { value: 'tsk_fast' } });
    fireEvent.click(view.getByText('session.identityPairLoadTask'));
    await waitFor(() => expect(pairResolvers['tsk_fast']).toBeDefined());

    pairResolvers['tsk_fast']!({ scope: 'pair', scopeKey: 'tsk_fast', content: 'Fast pair prompt', revision: 2, updatedAt: 2 });
    await waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Fast pair prompt');
    });
    pairResolvers['tsk_slow']!({ scope: 'pair', scopeKey: 'tsk_slow', content: 'Slow pair STALE', revision: 1, updatedAt: 1 });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Fast pair prompt');
  });

  it('locks manually loaded pair task key against concurrent CHANGED events and saves to the selected task', async () => {
    const handlers = new Set<(msg: ServerMessage) => void>();
    const mockWs = {
      onMessage: (fn: (msg: ServerMessage) => void) => {
        handlers.add(fn);
        return () => { handlers.delete(fn); };
      },
    } as unknown as WsClient;
    const emitChanged = (payload: Omit<SessionIdentityChangedMessage, 'type'>) => {
      const msg: SessionIdentityChangedMessage = { type: SESSION_IDENTITY_WS.CHANGED, ...payload };
      for (const fn of handlers) fn(msg);
    };

    const selectedResolvers: Array<(v: unknown) => void> = [];
    const pairRequestKeys: string[] = [];

    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope, key) => {
      if (scope === 'pair') {
        pairRequestKeys.push(key);
        if (key === 'tsk_selected') {
          return await new Promise((resolve) => { selectedResolvers.push(resolve as (v: unknown) => void); }) as never;
        }
        return {
          scope: 'pair',
          scopeKey: 'tsk_default',
          content: 'Default pair content',
          revision: 1,
          updatedAt: 1,
        } as never;
      }
      return null;
    });
    vi.mocked(saveSessionIdentityProfile).mockImplementation(async (input) => ({
      scope: input.scope,
      scopeKey: input.scopeKey,
      content: input.content,
      contentHash: 'h-pair-save',
      revision: 3,
      updatedAt: 30,
      source: 'web',
    } as never));

    const view = render(h(SessionIdentityTabs, {
      serverId: 'srv',
      sessionName: 'deck_imcodes_brain',
      ws: mockWs,
    }));

    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_pair' }));
    await waitFor(() => {
      expect(view.getByText('tsk_default')).toBeTruthy();
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Default pair content');
    });

    // Switch Task -> load tsk_selected (pending)
    fireEvent.click(view.getByText('session.identityPairSwitchTask'));
    pairRequestKeys.length = 0;

    // While detached with no loading target yet, CHANGED for tsk_default must NOT snap back
    emitChanged({ scope: 'pair', scopeKey: 'tsk_default', updatedAt: 5, source: 'mcp' });
    expect(pairRequestKeys).toEqual([]);

    fireEvent.input(view.getByLabelText('session-identity-pair-task-id'), { target: { value: 'tsk_selected' } });
    fireEvent.click(view.getByText('session.identityPairLoadTask'));
    await waitFor(() => expect(selectedResolvers.length).toBe(1));
    expect(pairRequestKeys).toEqual(['tsk_selected']);

    // Unrelated tsk_default and tsk_other CHANGED events must be ignored while tsk_selected is loading
    emitChanged({ scope: 'pair', scopeKey: 'tsk_default', updatedAt: 6, source: 'mcp' });
    emitChanged({ scope: 'pair', scopeKey: 'tsk_other', updatedAt: 7, source: 'mcp' });
    expect(pairRequestKeys).toEqual(['tsk_selected']);

    // CHANGED for tsk_selected must re-fetch ONLY tsk_selected (never '' / tsk_default)
    emitChanged({ scope: 'pair', scopeKey: 'tsk_selected', updatedAt: 8, source: 'mcp' });
    await waitFor(() => expect(selectedResolvers.length).toBe(2));
    expect(pairRequestKeys).toEqual(['tsk_selected', 'tsk_selected']);

    // Resolve stale req1 and fresh req2 -> displays tsk_selected updated content and saves to tsk_selected
    selectedResolvers[0]!({ scope: 'pair', scopeKey: 'tsk_selected', content: 'Selected v1', revision: 1, updatedAt: 1 });
    selectedResolvers[1]!({ scope: 'pair', scopeKey: 'tsk_selected', content: 'Selected v2 live', revision: 2, updatedAt: 8 });
    await waitFor(() => {
      expect(view.getByText('tsk_selected')).toBeTruthy();
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('Selected v2 live');
    });

    fireEvent.input(view.getByLabelText('session-identity-content') as HTMLTextAreaElement, { target: { value: 'Edited selected task' } });
    fireEvent.click(view.getByText('session.identityApply'));
    await waitFor(() => {
      expect(saveSessionIdentityProfile).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'pair', scopeKey: 'tsk_selected', content: 'Edited selected task' }),
        expect.objectContaining({ serverId: 'srv' }),
      );
    });
  });

  it('does not let background local project recheck (focus or timer) cancel an explicit forced Refresh', async () => {
    vi.useFakeTimers();

    const tmpResolvers: Array<(v: unknown) => void> = [];
    let holdTmpFetch = false;

    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope) => {
      if (scope === 'project') {
        if (holdTmpFetch) {
          return await new Promise((resolve) => { tmpResolvers.push(resolve as (v: unknown) => void); }) as never;
        }
        return {
          scope: 'project',
          scopeKey: 'tmp',
          content: 'local1',
          revision: 1,
          updatedAt: 1,
          canonicalProject: false,
        } as never;
      }
      return null;
    });

    const view = render(h(SessionIdentityTabs, {
      serverId: 'srv',
      sessionName: 'deck_tmp_brain',
    }));

    fireEvent.click(view.getByRole('tab', { name: 'session.identityScope_project' }));
    await vi.waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('local1');
    });

    // Make draft dirty and let periodic background poll detect remote local2
    fireEvent.input(view.getByLabelText('session-identity-content') as HTMLTextAreaElement, { target: { value: 'local draft' } });
    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope) => {
      if (scope === 'project') {
        if (holdTmpFetch) {
          return await new Promise((resolve) => { tmpResolvers.push(resolve as (v: unknown) => void); }) as never;
        }
        return {
          scope: 'project',
          scopeKey: 'tmp',
          content: 'local2',
          revision: 2,
          updatedAt: 2,
          canonicalProject: false,
        } as never;
      }
      return null;
    });

    await vi.advanceTimersByTimeAsync(LOCAL_PROJECT_RECHECK_INTERVAL_MS);
    await vi.waitFor(() => {
      expect(view.getByText('session.identityRemoteRefreshAction')).toBeTruthy();
    });

    // User clicks Refresh (suspended), then focus + 5s timer fire while Refresh is in-flight
    holdTmpFetch = true;
    fireEvent.click(view.getByText('session.identityRemoteRefreshAction'));
    await vi.waitFor(() => expect(tmpResolvers.length).toBe(1));

    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(LOCAL_PROJECT_RECHECK_INTERVAL_MS);
    // Background recheck must have skipped instead of spawning a second GET that cancels explicit Refresh!
    expect(tmpResolvers.length).toBe(1);

    // Resolve explicit Refresh -> updates to local2 and clears banner
    tmpResolvers.shift()!({
      scope: 'project',
      scopeKey: 'tmp',
      content: 'local2',
      revision: 2,
      updatedAt: 2,
      canonicalProject: false,
    });
    await vi.waitFor(() => {
      expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('local2');
      expect(view.queryByText('session.identityRemoteUpdatedNotice')).toBeNull();
    });

    // Also verify if user keeps typing AFTER clicking Refresh while focus fires, later typing stays protected
    fireEvent.input(view.getByLabelText('session-identity-content') as HTMLTextAreaElement, { target: { value: 'dirty again' } });
    vi.mocked(fetchSessionIdentityProfile).mockImplementation(async (scope) => {
      if (scope === 'project') {
        if (holdTmpFetch) {
          return await new Promise((resolve) => { tmpResolvers.push(resolve as (v: unknown) => void); }) as never;
        }
        return {
          scope: 'project',
          scopeKey: 'tmp',
          content: 'local3',
          revision: 3,
          updatedAt: 3,
          canonicalProject: false,
        } as never;
      }
      return null;
    });
    holdTmpFetch = false;
    await vi.advanceTimersByTimeAsync(LOCAL_PROJECT_RECHECK_INTERVAL_MS);
    await vi.waitFor(() => expect(view.getByText('session.identityRemoteRefreshAction')).toBeTruthy());

    holdTmpFetch = true;
    fireEvent.click(view.getByText('session.identityRemoteRefreshAction'));
    await vi.waitFor(() => expect(tmpResolvers.length).toBe(1));
    window.dispatchEvent(new Event('focus'));
    expect(tmpResolvers.length).toBe(1);

    fireEvent.input(view.getByLabelText('session-identity-content') as HTMLTextAreaElement, { target: { value: 'typed during refresh' } });
    tmpResolvers.shift()!({
      scope: 'project',
      scopeKey: 'tmp',
      content: 'local3',
      revision: 3,
      updatedAt: 3,
      canonicalProject: false,
    });
    await vi.advanceTimersByTimeAsync(15);
    expect((view.getByLabelText('session-identity-content') as HTMLTextAreaElement).value).toBe('typed during refresh');
    expect(view.getByText('session.identityRemoteUpdatedNotice')).toBeTruthy();
  });
});
