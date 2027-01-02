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
import {
  clearOverlayYields,
  hasAnyYieldedOverlay,
  jumpFromMemoryCenterToCloudDoc,
  jumpFromMemoryCenterToLegacyHistory,
  releaseOverlayYield,
} from '../src/components/memory-center/overlay-yield-store.js';
import { OpcHubModal } from '../src/components/opc/OpcHubModal.js';
import { applyOrgUnitsSnapshot, resetOrgUnitsStore } from '../src/stores/org-units-store.js';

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
    clearOverlayYields();
    resetOrgUnitsStore();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ ok: true, items: [], budget: { usedTokens: 0, capTokens: 10000 } }),
    })));
  });

  afterEach(() => {
    clearMemoryCenterState();
    clearOverlayYields();
    resetOrgUnitsStore();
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

  it('removes session-settings-child-overlay from OpcHubModal and yields/restores SessionSettingsDialog & OpcHubModal across active jumps', async () => {
    applyOrgUnitsSnapshot({
      units: [
        { id: 'ou-1', parentId: null, kind: 'group', name: 'Office', icon: null, sortOrder: 0, headServerId: null, headSessionKey: null, createdAt: 1, updatedAt: 1 },
      ],
      bindings: [],
      version: 1,
    }, { accountUserId: 'u1' });

    const onCloseSettings = vi.fn();
    const onCloseOpc = vi.fn();
    const openLegacyHistory = vi.fn();
    const openCloudDocPreview = vi.fn();

    renderSessionSettings(onCloseSettings);
    render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onOpenAdvancedManager={vi.fn()}
        onClose={onCloseOpc}
      />,
    );
    render(<MemoryCenterPanel />);

    const opcOverlay = document.querySelector('[data-testid="opc-hub-modal"]') as HTMLElement | null;
    expect(opcOverlay).not.toBeNull();
    expect(opcOverlay!.classList.contains('session-settings-child-overlay')).toBe(false);
    expect(opcOverlay!.classList.contains('opc-hub-backdrop')).toBe(true);

    const settingsOverlay = document.querySelector('.session-settings-overlay') as HTMLElement;
    const labelInput = document.querySelector('.session-settings-overlay input') as HTMLInputElement;
    fireEvent.input(labelInput, { target: { value: 'Unsaved Custom Label' } });
    expect(labelInput.value).toBe('Unsaved Custom Label');

    await act(async () => {
      openMemoryCenterPanel({ tab: 'history', serverId: 'srv-1', projectKey: 'repo/app' });
    });

    // Blank docId must be a no-op and must not strand overlays yielded.
    await act(async () => {
      jumpFromMemoryCenterToCloudDoc('   ', {
        closeMemoryCenter: closeMemoryCenterPanel,
        openCloudDocPreview,
      });
    });
    expect(hasAnyYieldedOverlay()).toBe(false);
    expect(openCloudDocPreview).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="memory-center-panel"]')).not.toBeNull();

    // Active jump to Legacy History yields both SessionSettingsDialog and OpcHubModal without unmounting.
    await act(async () => {
      jumpFromMemoryCenterToLegacyHistory({
        closeMemoryCenter: closeMemoryCenterPanel,
        openLegacyHistory,
      });
    });
    expect(openLegacyHistory).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="memory-center-panel"]')).toBeNull();
    expect(settingsOverlay.classList.contains('is-yielded')).toBe(true);
    expect(settingsOverlay.getAttribute('aria-hidden')).toBe('true');
    expect(opcOverlay!.classList.contains('is-yielded')).toBe(true);

    // Yielded dialogs ignore Escape.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseSettings).not.toHaveBeenCalled();
    expect(onCloseOpc).not.toHaveBeenCalled();

    // Opening Cloud Doc concurrently keeps overlays yielded until BOTH targets close.
    await act(async () => {
      jumpFromMemoryCenterToCloudDoc('cdoc_123', {
        closeMemoryCenter: closeMemoryCenterPanel,
        openCloudDocPreview,
      });
    });
    expect(openCloudDocPreview).toHaveBeenCalledWith('cdoc_123');

    await act(async () => {
      releaseOverlayYield('legacy_history');
    });
    expect(settingsOverlay.classList.contains('is-yielded')).toBe(true);

    await act(async () => {
      releaseOverlayYield('cloud_docs');
    });
    expect(settingsOverlay.classList.contains('is-yielded')).toBe(false);
    expect(settingsOverlay.getAttribute('aria-hidden')).toBeNull();
    expect(opcOverlay!.classList.contains('is-yielded')).toBe(false);
    // Unsaved edits in SessionSettingsDialog survive the entire jump round-trip.
    expect((document.querySelector('.session-settings-overlay input') as HTMLInputElement).value).toBe('Unsaved Custom Label');
  });

  it('scopes yields to already-mounted callers: later-opened Settings/OPC and re-targeted Settings start visible', async () => {
    applyOrgUnitsSnapshot({
      units: [
        { id: 'ou-1', parentId: null, kind: 'group', name: 'Office', icon: null, sortOrder: 0, headServerId: null, headSessionKey: null, createdAt: 1, updatedAt: 1 },
      ],
      bindings: [],
      version: 1,
    }, { accountUserId: 'u1' });

    // 1. Topbar jump with ZERO caller dialogs mounted: later-opened Settings & OPC must start visible.
    render(<MemoryCenterPanel />);
    await act(async () => {
      openMemoryCenterPanel({ tab: 'history', serverId: 'srv-1', projectKey: 'repo/app' });
    });
    await act(async () => {
      jumpFromMemoryCenterToLegacyHistory({
        closeMemoryCenter: closeMemoryCenterPanel,
        openLegacyHistory: vi.fn(),
      });
    });
    expect(hasAnyYieldedOverlay()).toBe(false);

    const lateSettings = renderSessionSettings(vi.fn());
    const lateSettingsOverlay = document.querySelector('.session-settings-overlay') as HTMLElement;
    expect(lateSettingsOverlay.classList.contains('is-yielded')).toBe(false);
    expect(lateSettingsOverlay.getAttribute('aria-hidden')).toBeNull();

    // 2. Yield the now-open Settings dialog, then open OPC -> Settings stays yielded, OPC starts visible!
    await act(async () => {
      openMemoryCenterPanel({ tab: 'history', serverId: 'srv-1', projectKey: 'repo/app' });
    });
    await act(async () => {
      jumpFromMemoryCenterToLegacyHistory({
        closeMemoryCenter: closeMemoryCenterPanel,
        openLegacyHistory: vi.fn(),
      });
    });
    expect(lateSettingsOverlay.classList.contains('is-yielded')).toBe(true);

    render(
      <OpcHubModal
        accountUserId="u1"
        selectedServerId="srv-1"
        onOpenAdvancedManager={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const lateOpcOverlay = document.querySelector('[data-testid="opc-hub-modal"]') as HTMLElement;
    expect(lateOpcOverlay.classList.contains('is-yielded')).toBe(false);
    expect(lateOpcOverlay.getAttribute('aria-hidden')).toBeNull();

    // 3. Re-targeting an already-mounted yielded SessionSettingsDialog clears its yield so the new session is visible.
    lateSettings.rerender(
      <SessionSettingsDialog
        serverId="srv-1"
        sessionName="deck_other_brain"
        label="Other"
        description=""
        cwd="/work/other"
        type="claude-code"
        surface="session"
        projectKey="repo/other"
        accountUserId="u1"
        ws={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(lateSettingsOverlay.classList.contains('is-yielded')).toBe(false);
    });
    expect(lateSettingsOverlay.getAttribute('aria-hidden')).toBeNull();
  });

  it('keeps .session-settings-overlay.is-yielded and .opc-hub-backdrop.is-yielded hidden without breaking pointer pass-through', () => {
    const darkCss = readStylesheetWithImports(resolve(import.meta.dirname, '../src/styles.css'));
    expect(darkCss).toMatch(/\.session-settings-overlay\.is-yielded\s*\{[^}]*visibility:\s*hidden[^}]*pointer-events:\s*none/);
    expect(darkCss).toMatch(/\.opc-hub-backdrop\.is-yielded\s*\{[^}]*visibility:\s*hidden[^}]*pointer-events:\s*none/);
  });
});
