/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, cleanup } from '@testing-library/preact';
import {
  __resetSessionRepoContextStoreForTests,
  clearSessionRepoContexts,
  getSessionRepoContext,
  ingestSessionRepoContext,
} from '../src/session-repo-context-store.js';
import { FS_SESSION_ROOT_PATH } from '../../src/shared/transport/fs.js';
import { configureExpectedUserId } from '../src/api.js';
import { SessionRepoBranchSummary } from '../src/components/SessionRepoBranchSummary.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'repo.branch_summary_title') return `Current branch: ${opts?.branch}`;
      if (key === 'repo.branch_summary_label') return `Open repository information for branch ${opts?.branch}`;
      const map: Record<string, string> = {
        'repo.info_title': 'Repository information',
        'repo.info_current_branch': 'Branch',
        'repo.info_project_dir': 'Project',
        'repo.info_repository': 'Repository',
        'repo.info_provider': 'Provider',
        'repo.info_default_branch': 'Default',
      };
      return map[key] ?? key;
    },
  }),
}));

describe('session repo context store and summary', () => {
  beforeEach(() => {
    cleanup();
    __resetSessionRepoContextStoreForTests();
  });

  it('preserves daemon-shaped currentBranch and rejects older generations', () => {
    expect(ingestSessionRepoContext({
      sessionId: 'deck_proj_brain',
      projectDir: '/repo/project',
      context: {
        status: 'ok',
        info: { platform: 'github', owner: 'acme', repo: 'widgets', currentBranch: 'feature/a' },
        repoGeneration: 20,
        detectedAt: 2000,
      },
    })).toBe(true);
    expect(getSessionRepoContext('deck_proj_brain', '/repo/project')?.currentBranch).toBe('feature/a');

    expect(ingestSessionRepoContext({
      sessionId: 'deck_proj_brain',
      projectDir: '/repo/project',
      context: {
        status: 'ok',
        info: { platform: 'github', owner: 'acme', repo: 'widgets', currentBranch: 'old' },
        repoGeneration: 19,
        detectedAt: 3000,
      },
    })).toBe(false);
    expect(getSessionRepoContext('deck_proj_brain', '/repo/project')?.currentBranch).toBe('feature/a');
  });

  it('uses the newest project generation across exact session and project-wide entries', () => {
    ingestSessionRepoContext({
      sessionId: 'deck_proj_brain',
      projectDir: '/repo/project',
      context: {
        status: 'ok',
        info: { currentBranch: 'main' },
        repoGeneration: 10,
        detectedAt: 1000,
      },
    });

    expect(ingestSessionRepoContext({
      projectDir: '/repo/project',
      context: {
        status: 'ok',
        info: { currentBranch: 'feature/a' },
        repoGeneration: 11,
        detectedAt: 1100,
      },
    })).toBe(true);

    expect(getSessionRepoContext('deck_proj_brain', '/repo/project')?.currentBranch).toBe('feature/a');
  });

  it('rejects session-specific updates that are older than project-wide context', () => {
    ingestSessionRepoContext({
      projectDir: '/repo/project',
      context: {
        status: 'ok',
        info: { currentBranch: 'feature/a' },
        repoGeneration: 20,
        detectedAt: 2000,
      },
    });

    expect(ingestSessionRepoContext({
      sessionId: 'deck_proj_brain',
      projectDir: '/repo/project',
      context: {
        status: 'ok',
        info: { currentBranch: 'main' },
        repoGeneration: 19,
        detectedAt: 3000,
      },
    })).toBe(false);

    expect(getSessionRepoContext('deck_proj_brain', '/repo/project')?.currentBranch).toBe('feature/a');
  });

  it('renders a branch-only compact summary without an inline repo popover', () => {
    ingestSessionRepoContext({
      sessionId: 'deck_proj_brain',
      projectDir: '/repo/project',
      context: {
        status: 'ok',
        info: {
          platform: 'github',
          owner: 'acme',
          repo: 'widgets',
          defaultBranch: 'main',
          currentBranch: 'feature/a',
        },
        repoGeneration: 1,
        detectedAt: 1000,
      },
    });

    render(<SessionRepoBranchSummary sessionId="deck_proj_brain" projectDir="/repo/project" />);
    expect(screen.getByRole('button', { name: 'Open repository information for branch feature/a' })).toBeDefined();
    expect(screen.getByText('feature/a')).toBeDefined();
    expect(screen.queryByText('acme/widgets')).toBeNull();
    expect(screen.queryByText('main')).toBeNull();

    fireEvent.click(screen.getByRole('button'));
    expect(screen.queryByText('Repository information')).toBeNull();
    expect(screen.queryByText('acme/widgets')).toBeNull();
    expect(screen.queryByText('main')).toBeNull();
  });

  it('delegates click to repo panel opener when provided', () => {
    const onOpenRepo = vi.fn();
    ingestSessionRepoContext({
      sessionId: 'deck_proj_brain',
      projectDir: '/repo/project',
      context: { status: 'ok', info: { currentBranch: 'main' }, repoGeneration: 1 },
    });
    render(<SessionRepoBranchSummary sessionId="deck_proj_brain" projectDir="/repo/project" onOpenRepo={onOpenRepo} />);

    fireEvent.click(screen.getByRole('button'));
    expect(onOpenRepo).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Repository information')).toBeNull();
  });

  it('falls back between FS_SESSION_ROOT_PATH and concrete projectDir for session lookups', () => {
    // Ingest under FS_SESSION_ROOT_PATH for a session (e.g. from tab share auto-detect)
    ingestSessionRepoContext({
      sessionId: 'deck_proj_brain',
      projectDir: FS_SESSION_ROOT_PATH,
      context: {
        status: 'ok',
        info: { currentBranch: 'feature/tab-branch' },
        repoGeneration: 5,
        detectedAt: 5000,
      },
    });

    // Lookup with concrete projectDir should fall back to FS_SESSION_ROOT_PATH
    expect(getSessionRepoContext('deck_proj_brain', '/real/host/path')?.currentBranch).toBe('feature/tab-branch');

    // Ingest under concrete path for another session
    ingestSessionRepoContext({
      sessionId: 'deck_proj_other',
      projectDir: '/real/host/path',
      context: {
        status: 'ok',
        info: { currentBranch: 'feature/concrete-branch' },
        repoGeneration: 6,
        detectedAt: 6000,
      },
    });

    // Lookup with FS_SESSION_ROOT_PATH should fall back to the session's concrete path
    expect(getSessionRepoContext('deck_proj_other', FS_SESSION_ROOT_PATH)?.currentBranch).toBe('feature/concrete-branch');
  });

  it('isolates context across serverId for identical projectDir and clears via clearSessionRepoContexts()', () => {
    ingestSessionRepoContext({
      sessionId: 'deck_brain',
      projectDir: '/repo/shared',
      serverId: 'srv-1',
      context: { status: 'ok', info: { currentBranch: 'branch-srv1' }, repoGeneration: 10 },
    });
    ingestSessionRepoContext({
      sessionId: 'deck_brain',
      projectDir: '/repo/shared',
      serverId: 'srv-2',
      context: { status: 'ok', info: { currentBranch: 'branch-srv2' }, repoGeneration: 2 },
    });

    expect(getSessionRepoContext('deck_brain', '/repo/shared', 'srv-1')?.currentBranch).toBe('branch-srv1');
    expect(getSessionRepoContext('deck_brain', '/repo/shared', 'srv-2')?.currentBranch).toBe('branch-srv2');

    clearSessionRepoContexts();
    expect(getSessionRepoContext('deck_brain', '/repo/shared', 'srv-1')).toBeNull();
    expect(getSessionRepoContext('deck_brain', '/repo/shared', 'srv-2')).toBeNull();
  });

  it('renders SessionRepoBranchSummary isolated by serverId for identical sessionId and projectDir', () => {
    ingestSessionRepoContext({
      sessionId: 'deck_brain',
      projectDir: '/repo/shared',
      serverId: 'srv-1',
      context: { status: 'ok', info: { currentBranch: 'branch-srv1' }, repoGeneration: 10 },
    });
    ingestSessionRepoContext({
      sessionId: 'deck_brain',
      projectDir: '/repo/shared',
      serverId: 'srv-2',
      context: { status: 'ok', info: { currentBranch: 'branch-srv2' }, repoGeneration: 2 },
    });

    const { rerender } = render(
      <SessionRepoBranchSummary sessionId="deck_brain" projectDir="/repo/shared" serverId="srv-1" />,
    );
    expect(screen.getByText('branch-srv1')).toBeTruthy();
    expect(screen.queryByText('branch-srv2')).toBeNull();

    rerender(
      <SessionRepoBranchSummary sessionId="deck_brain" projectDir="/repo/shared" serverId="srv-2" />,
    );
    expect(screen.getByText('branch-srv2')).toBeTruthy();
    expect(screen.queryByText('branch-srv1')).toBeNull();

    rerender(
      <SessionRepoBranchSummary sessionId="deck_brain" projectDir="/repo/shared" serverId="srv-3" />,
    );
    expect(screen.queryByText('branch-srv1')).toBeNull();
    expect(screen.queryByText('branch-srv2')).toBeNull();
  });

  it('isolates FS_SESSION_ROOT_PATH concrete fallback across accounts', () => {
    configureExpectedUserId('user-a');
    ingestSessionRepoContext({
      sessionId: 'deck_proj_cross',
      projectDir: '/real/host/a',
      serverId: 'srv-1',
      context: { status: 'ok', info: { currentBranch: 'branch-user-a' }, repoGeneration: 10 },
    });
    expect(getSessionRepoContext('deck_proj_cross', FS_SESSION_ROOT_PATH, 'srv-1')?.currentBranch).toBe('branch-user-a');

    configureExpectedUserId('user-b');
    expect(getSessionRepoContext('deck_proj_cross', FS_SESSION_ROOT_PATH, 'srv-1')).toBeNull();
    configureExpectedUserId(null);
  });
});


