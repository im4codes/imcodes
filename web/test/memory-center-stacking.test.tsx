/**
 * @vitest-environment jsdom
 */
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readStylesheetWithImports } from './helpers/read-css.js';
import {
  clearMemoryCenterState,
  closeMemoryCenterPanel,
  openMemoryCenterPanel,
  useMemoryCenterOpen,
} from '../src/components/memory-center/memory-center-store.js';
import { MemoryCenterPanel } from '../src/components/memory-center/MemoryCenterPanel.js';
import { LegacyPreferencesCleanupSection } from '../src/components/memory-center/LegacyPreferencesCleanupModal.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
  }),
}));

vi.mock('../src/api.js', () => ({
  patchSession: vi.fn().mockResolvedValue({ ok: true }),
  patchSubSession: vi.fn().mockResolvedValue({ ok: true }),
  fetchSessionSupervisorDefaultsState: vi.fn().mockResolvedValue(null),
  saveSessionSupervisorDefaultsState: vi.fn().mockResolvedValue(null),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  saveSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  switchExecutionPoolModels: vi.fn().mockResolvedValue(null),
  fetchSessionSupervisorExecutionPoolCatalog: vi.fn().mockResolvedValue([]),
  getUserPref: vi.fn().mockResolvedValue(null),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  onUserPrefChanged: () => () => undefined,
  fetchSessionIdentityProfile: vi.fn().mockResolvedValue(null),
  saveSessionIdentityProfile: vi.fn().mockResolvedValue(null),
  clearSessionIdentityProfile: vi.fn().mockResolvedValue(null),
}));

vi.mock('../src/components/file-browser-lazy.js', () => ({
  FileBrowser: () => null,
}));

vi.mock('../src/components/memory-center/important-memory-compaction-api.js', () => ({
  previewLegacyPreferencesCleanupApi: vi.fn().mockResolvedValue({
    ok: true,
    hasBlock: true,
    scopeKey: 'repo/app',
    identityRevision: 1,
    identityContentHash: 'hash-1',
    content: '<!-- IMCODES_PROJECT_PREFERENCES_START -->\n- legacy rule\n<!-- IMCODES_PROJECT_PREFERENCES_END -->',
    items: [
      {
        id: 'item-1',
        rawText: '- legacy rule',
        disposition: 'keep_identity',
        reason: 'rule',
        reasonCode: 'rule',
      },
    ],
  }),
  applyLegacyPreferencesCleanupApi: vi.fn().mockResolvedValue({ ok: true }),
}));

import { SessionSettingsDialog } from '../src/components/SessionSettingsDialog.js';

function collectEffectiveZIndex(css: string, selector: string): { last: number | null; all: number[] } {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ruleRe = new RegExp(`(?:^|[};,\\s])${escaped}\\s*\\{([^}]*)\\}`, 'g');
  const all: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = ruleRe.exec(css)) !== null) {
    const zMatch = /z-index\s*:\s*(\d+)/.exec(match[1]);
    if (zMatch) {
      all.push(Number(zMatch[1]));
    }
  }
  return { last: all.length > 0 ? all[all.length - 1] : null, all };
}

function renderSessionSettings(onClose: () => void) {
  return render(
    <SessionSettingsDialog
      serverId="srv-1"
      sessionName="deck_app_brain"
      label="App"
      description=""
      cwd="/work/app"
      type="claude-code"
      surface="session"
      projectKey="repo/app"
      accountUserId="u1"
      ws={null}
      onClose={onClose}
      onSaved={vi.fn()}
    />,
  );
}

describe('MemoryCenterPanel stacking & Escape hierarchy', () => {
  beforeEach(() => {
    clearMemoryCenterState();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ ok: true, items: [], budget: { usedTokens: 0, capTokens: 10000 } }),
    })));
  });

  afterEach(() => {
    clearMemoryCenterState();
    cleanup();
    vi.unstubAllGlobals();
  });

  it('keeps .mc-backdrop at max overlay z-index above has-child-dialog and OpcHubModal with safe-area padding', () => {
    const darkCss = readStylesheetWithImports(resolve(import.meta.dirname, '../src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(import.meta.dirname, '../src/styles-light.css'));

    const mcZ = collectEffectiveZIndex(darkCss, '.mc-backdrop');
    const childZ = collectEffectiveZIndex(darkCss, '.session-settings-child-overlay');
    const parentChildZ = collectEffectiveZIndex(darkCss, '.session-settings-overlay.has-child-dialog');
    const orgZ = collectEffectiveZIndex(darkCss, '.org-modal-backdrop');
    const opcZ = collectEffectiveZIndex(darkCss, '.opc-hub-backdrop');

    expect(mcZ.last).toBe(2147483647);
    expect(mcZ.all.every((z) => z >= 2147483647)).toBe(true);
    expect(childZ.last).toBe(2147483647);
    expect(orgZ.last).toBe(2147483647);
    expect(parentChildZ.last).toBe(2147483646);
    expect(opcZ.last).toBe(2147483645);
    expect(mcZ.last!).toBeGreaterThan(parentChildZ.last!);
    expect(mcZ.last!).toBeGreaterThan(opcZ.last!);

    // Light stylesheet must not downgrade .mc-backdrop or .session-settings-child-overlay.
    expect(collectEffectiveZIndex(lightCss, '.mc-backdrop').all.every((z) => z >= 2147483647)).toBe(true);
    expect(collectEffectiveZIndex(lightCss, '.session-settings-child-overlay').all.every((z) => z >= 2147483647)).toBe(true);

    // Safe-area padding must be preserved in base and mobile media rules.
    const mcPaddingMatches = [...darkCss.matchAll(/\.mc-backdrop\s*\{([^}]*)\}/g)];
    expect(mcPaddingMatches.length).toBeGreaterThanOrEqual(2);
    for (const m of mcPaddingMatches) {
      if (m[1].includes('padding')) {
        expect(m[1]).toContain('var(--sat, 0px)');
        expect(m[1]).toContain('env(safe-area-inset-bottom, 0px)');
      }
    }
  });

  it('adds has-child-dialog on SessionSettingsDialog, portals MemoryCenterPanel on top, and unwinds Escape cleanly', async () => {
    const onCloseParent = vi.fn();
    renderSessionSettings(onCloseParent);
    render(<MemoryCenterPanel />);

    const parentOverlay = document.querySelector('.session-settings-overlay') as HTMLElement | null;
    expect(parentOverlay).not.toBeNull();
    expect(parentOverlay!.classList.contains('has-child-dialog')).toBe(false);

    await act(async () => {
      openMemoryCenterPanel({ tab: 'important', serverId: 'srv-1', projectKey: 'repo/app' });
    });

    const mcOverlay = document.querySelector('[data-testid="memory-center-panel"]') as HTMLElement | null;
    expect(mcOverlay).not.toBeNull();
    expect(parentOverlay!.classList.contains('has-child-dialog')).toBe(true);

    const allOverlays = [...document.querySelectorAll('.dialog-overlay')];
    expect(allOverlays[allOverlays.length - 1]).toBe(mcOverlay);

    // First Escape closes only MemoryCenterPanel and leaves SessionSettingsDialog open.
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="memory-center-panel"]')).toBeNull();
    });
    expect(onCloseParent).not.toHaveBeenCalled();
    expect(parentOverlay!.classList.contains('has-child-dialog')).toBe(false);

    // Second Escape closes SessionSettingsDialog.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseParent).toHaveBeenCalledTimes(1);
  });

  it('unwinds Escape in top-most order: LegacyPreferencesCleanupModal -> MemoryCenterPanel -> SessionSettingsDialog', async () => {
    const onCloseParent = vi.fn();
    renderSessionSettings(onCloseParent);
    render(<MemoryCenterPanel />);
    await act(async () => {
      openMemoryCenterPanel({ tab: 'important', serverId: 'srv-1', projectKey: 'repo/app' });
    });
    const { getByTestId } = render(
      <LegacyPreferencesCleanupSection serverId="srv-1" projectKey="repo/app" />,
    );

    await waitFor(() => {
      expect(getByTestId('mc-legacy-cleanup-open-btn')).toBeTruthy();
    });
    fireEvent.click(getByTestId('mc-legacy-cleanup-open-btn'));

    const cleanupModal = await waitFor(() => {
      const el = document.querySelector('[data-testid="mc-legacy-cleanup-modal"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    const mcOverlay = document.querySelector('[data-testid="memory-center-panel"]') as HTMLElement;
    const allOverlays = [...document.querySelectorAll('.dialog-overlay')];
    expect(allOverlays[allOverlays.length - 1]).toBe(cleanupModal);

    // 1st Escape: closes only LegacyPreferencesCleanupModal.
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="mc-legacy-cleanup-modal"]')).toBeNull();
    });
    expect(document.querySelector('[data-testid="memory-center-panel"]')).toBe(mcOverlay);
    expect(onCloseParent).not.toHaveBeenCalled();

    // 2nd Escape: closes MemoryCenterPanel.
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="memory-center-panel"]')).toBeNull();
    });
    expect(onCloseParent).not.toHaveBeenCalled();

    // 3rd Escape: closes SessionSettingsDialog.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseParent).toHaveBeenCalledTimes(1);
  });

  it('useMemoryCenterOpen only re-renders when open toggles, not on tab or focus updates', async () => {
    let renders = 0;
    function Probe() {
      const open = useMemoryCenterOpen();
      renders += 1;
      return <div data-testid="probe">{String(open)}</div>;
    }
    const { getByTestId } = render(<Probe />);
    expect(getByTestId('probe').textContent).toBe('false');
    expect(renders).toBe(1);

    await act(async () => {
      openMemoryCenterPanel({ tab: 'important', serverId: 'srv-1' });
    });
    expect(getByTestId('probe').textContent).toBe('true');
    expect(renders).toBe(2);

    // Updating tab/focus while already open must NOT re-render the subscriber.
    await act(async () => {
      openMemoryCenterPanel({ tab: 'knowledge', focusMemoryId: 'mem-1', serverId: 'srv-1' });
      openMemoryCenterPanel({ tab: 'identity', focusMemoryId: 'mem-2', serverId: 'srv-1' });
    });
    expect(renders).toBe(2);

    await act(async () => {
      closeMemoryCenterPanel();
    });
    expect(getByTestId('probe').textContent).toBe('false');
    expect(renders).toBe(3);
  });
});
