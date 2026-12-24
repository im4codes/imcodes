/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/preact';

// Swappable translator so individual tests can verify translated rendering
// against a real locale dictionary (e.g. zh-CN). Default behaviour matches
// the previous mock — fallback string, then last segment of the key.
type TranslatorFn = (key: string, fallback?: string) => string;
const DEFAULT_TRANSLATOR: TranslatorFn = (key, fallback) => fallback ?? key.split('.').pop() ?? key;
let currentTranslator: TranslatorFn = DEFAULT_TRANSLATOR;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => currentTranslator(key, fallback),
  }),
}));

const getUserPrefMock = vi.fn();
const saveUserPrefMock = vi.fn();
const onUserPrefChangedMock = vi.fn((cb: (key: string, value: unknown) => void) => {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ key?: string; value?: unknown }>).detail;
    if (!detail?.key) return;
    cb(detail.key, detail.value);
  };
  window.addEventListener('imcodes:user-pref-changed', handler as EventListener);
  return () => window.removeEventListener('imcodes:user-pref-changed', handler as EventListener);
});

vi.mock('../../src/api.js', () => ({
  getUserPref: (...args: unknown[]) => getUserPrefMock(...args),
  saveUserPref: (...args: unknown[]) => saveUserPrefMock(...args),
  onUserPrefChanged: (...args: unknown[]) => onUserPrefChangedMock(...args as Parameters<typeof onUserPrefChangedMock>),
}));

import { P2pConfigPanel, type P2pConfigPanelCapabilitySource } from '../../src/components/P2pConfigPanel.js';
import type { P2pSavedConfig } from '@shared/p2p-modes.js';
import { MAX_P2P_PARTICIPANTS } from '@shared/p2p-config-events.js';
import { readFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';

const sessions = [
  { name: 'deck_proj_brain', agentType: 'claude-code-sdk', state: 'running' },
  { name: 'deck_proj_w1', agentType: 'codex', state: 'idle' },
];

const subSessions = [
  { sessionName: 'deck_sub_abc', type: 'qwen', label: 'worker', state: 'running', parentSession: 'deck_proj_brain' },
  { sessionName: 'deck_sub_cli', type: 'codex', label: 'reviewer', state: 'running', parentSession: 'deck_proj_brain' },
  { sessionName: 'deck_sub_def', type: 'shell', label: null, state: 'idle' },
];

function renderPanel(overrides: {
  sessions?: typeof sessions;
  subSessions?: typeof subSessions;
  activeSession?: string;
  serverId?: string | null;
  initialTab?: 'participants' | 'combos' | 'advanced';
  onClose?: () => void;
  onSave?: (cfg: P2pSavedConfig) => void;
  onPersistDaemonConfig?: (scopeSession: string, cfg: P2pSavedConfig) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  daemonCapabilitySource?: P2pConfigPanelCapabilitySource | null;
} = {}) {
  // Default to a fresh capability source so the advanced launch gate doesn't
  // accidentally block tests that don't care about it. Pass `null` explicitly
  // to opt out (e.g. tests that exercise the stale-capability path).
  const daemonCapabilitySource = overrides.daemonCapabilitySource === undefined
    ? undefined
    : overrides.daemonCapabilitySource;
  const props = {
    sessions: overrides.sessions ?? sessions,
    subSessions: overrides.subSessions ?? subSessions,
    activeSession: overrides.activeSession ?? 'deck_proj_brain',
    serverId: overrides.serverId ?? 'srv-main',
    initialTab: overrides.initialTab,
    onClose: overrides.onClose ?? vi.fn(),
    onSave: overrides.onSave ?? vi.fn(),
    onPersistDaemonConfig: overrides.onPersistDaemonConfig,
    daemonCapabilitySource,
  };
  return render(<P2pConfigPanel {...props} />);
}

/** Flush all pending microtasks/promises (async useEffect + nested awaits).
 *  Increased iterations for nested getUserPref fallback chain. */
async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const callsForPrefKey = (key: string) => getUserPrefMock.mock.calls.filter((call) => call[0] === key);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('P2pConfigPanel', () => {
  beforeEach(() => {
    getUserPrefMock.mockResolvedValue(null);
    saveUserPrefMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    currentTranslator = DEFAULT_TRANSLATOR;
  });

  it('keeps the mobile settings sheet inside the visual viewport above browser chrome', () => {
    const source = readFileSync(joinPath(__dirname, '../../src/components/P2pConfigPanel.tsx'), 'utf8');

    expect(source).toContain("const mobilePanelHeight = 'calc(var(--vvh, var(--imcodes-ui-dvh)) - env(safe-area-inset-top, 0px) - 12px)'");
    expect(source).toContain("padding: '12px 20px calc(env(safe-area-inset-bottom, 0px) + 16px)'");
    expect(source).toMatch(/const bodyStyle[\s\S]*?minHeight:\s*0/);
    expect(source).not.toContain("calc(100vh - env(safe-area-inset-top, 0px) - 12px)");
  });

  it('renders session list excluding shell and script types', async () => {
    renderPanel({
      sessions: [
        { name: 'deck_proj_brain', agentType: 'claude-code-sdk', state: 'running' },
        { name: 'deck_proj_w1', agentType: 'shell', state: 'idle' },
        { name: 'deck_proj_w2', agentType: 'script', state: 'idle' },
      ],
      subSessions: [
        { sessionName: 'deck_sub_worker', type: 'qwen', label: 'worker', state: 'running', parentSession: 'deck_proj_brain' },
      ],
    });

    // Wait for loading to complete
    await flush();

    // Main/brain session is the Team host and must not be listed as a member.
    expect(screen.queryByText('brain')).toBeNull();
    expect(screen.getByText('worker')).toBeDefined();

    // shell and script sessions should not appear
    expect(screen.queryByText('w1')).toBeNull();
    expect(screen.queryByText('w2')).toBeNull();
  });

  it('shows loading UI until a cold P2P preference load resolves', async () => {
    const primary = deferred<unknown | null>();
    getUserPrefMock.mockImplementation((key: string) => {
      if (key === 'p2p_session_config:srv-main:deck_proj_brain') return primary.promise;
      return Promise.resolve(null);
    });

    renderPanel();
    expect(screen.getByText('…')).toBeDefined();
    expect(screen.queryByText('brain')).toBeNull();

    await act(async () => {
      primary.resolve(null);
      await primary.promise;
    });
    await flush();
    expect(screen.queryByText('brain')).toBeNull();
    expect(screen.getByText('worker')).toBeDefined();
  });

  it('excludes shell type from subSessions', async () => {
    renderPanel();
    await flush();

    // gemini sub-session with label 'worker' should appear
    expect(screen.getByText('worker')).toBeDefined();

    // shell sub-session 'deck_sub_def' should not appear (short name would be 'def')
    expect(screen.queryByText('def')).toBeNull();
  });

  it('shows rounds selector with buttons for 1, 2, 3, 5', async () => {
    renderPanel();
    await flush();

    // ROUND_OPTIONS = [1, 2, 3, 5]
    const buttons = screen.getAllByRole('button');
    const roundButtons = buttons.filter((b) => ['1', '2', '3', '5'].includes(b.textContent ?? ''));
    expect(roundButtons.length).toBe(4);
  });

  it('loads saved rounds from getUserPref on mount', async () => {
    const savedConfig: P2pSavedConfig = {
      sessions: {},
      rounds: 5,
    };
    getUserPrefMock.mockResolvedValue(JSON.stringify(savedConfig));

    renderPanel();
    await flush();

    // Round button 5 should be active (has blue border style)
    // We verify by checking the button exists and was set
    const buttons = screen.getAllByRole('button');
    const btn5 = buttons.find((b) => b.textContent === '5');
    expect(btn5).toBeDefined();
  });

  it('defaults hop timeout to 8 minutes for new configs', async () => {
    const onSave = vi.fn();
    renderPanel({ onSave });
    await flush();

    const timeoutInput = screen.getByRole('spinbutton') as HTMLInputElement;
    expect(timeoutInput.value).toBe('8');

    const saveBtn = screen.getByText('settings_save');
    await act(async () => {
      fireEvent.click(saveBtn);
    });
    await flush();

    const cfg: P2pSavedConfig = onSave.mock.calls[0][0];
    expect(cfg.hopTimeoutMinutes).toBe(8);
  });

  it('calls onSave with correct config shape when save is clicked', async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    // Use sub-sessions with parentSession matching activeSession
    renderPanel({
      onSave, onClose,
      subSessions: [
        { sessionName: 'deck_sub_abc', type: 'gemini', label: 'worker', state: 'running', parentSession: 'deck_proj_brain' },
        { sessionName: 'deck_sub_def', type: 'shell', label: null, state: 'idle', parentSession: 'deck_proj_brain' },
      ],
    });
    await flush();

    const saveBtn = screen.getByText('settings_save');
    await act(async () => {
      fireEvent.click(saveBtn);
    });
    await flush();

    expect(onSave).toHaveBeenCalledOnce();
    const cfg: P2pSavedConfig = onSave.mock.calls[0][0];

    // Active/main session is the host, not a Team member.
    expect(cfg.sessions['deck_proj_brain']).toBeUndefined();
    expect(cfg.sessions['deck_sub_abc']).toBeDefined();
    // shell sub-session should not be included
    expect(cfg.sessions['deck_sub_def']).toBeUndefined();
    expect(typeof cfg.rounds).toBe('number');
  });

  it('preserves loaded session modes when saving', async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'p2p_session_config:srv-main:deck_proj_brain') {
        return JSON.stringify({ sessions: { deck_sub_abc: { enabled: true, mode: 'audit' } }, rounds: 3 });
      }
      return null;
    });
    renderPanel({ onSave, onClose });
    await flush();

    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    expect(selects.length).toBeGreaterThan(0);

    const saveBtn = screen.getByText('settings_save');
    await act(async () => {
      fireEvent.click(saveBtn);
    });
    await flush();

    const cfg: P2pSavedConfig = onSave.mock.calls[0][0];
    expect(cfg.sessions.deck_proj_brain).toBeUndefined();
    expect(cfg.sessions.deck_sub_abc).toMatchObject({ enabled: true, mode: 'audit' });
  }, 15_000);

  it('calls onClose when the close button (✕) is clicked', async () => {
    const onClose = vi.fn();
    renderPanel({ onClose });
    await flush();

    // The ✕ button in the header
    const closeBtn = screen.getByText('✕');
    fireEvent.click(closeBtn);

    expect(onClose).toHaveBeenCalledOnce();
  });

  it('calls onClose when the secondary close button in footer is clicked', async () => {
    const onClose = vi.fn();
    renderPanel({ onClose });
    await flush();

    const cancelBtn = screen.getByText('settings_close');
    fireEvent.click(cancelBtn);

    expect(onClose).toHaveBeenCalledOnce();
  });

  it('can open directly on the combos tab', async () => {
    renderPanel({ initialTab: 'combos' });
    await flush();

    expect(screen.getByText('+mode_brainstorm')).toBeDefined();
    expect(screen.queryByText('brain')).toBeNull();
  });

  // ── R3 v2 PR-θ — dedicated advanced workflow tab ─────────────────────────
  it('removes the advanced workflow tab and safely ignores legacy workflow config fields on load', async () => {
    getUserPrefMock.mockResolvedValueOnce({
      key: 'p2p_config_srv-1_deck_proj_brain',
      value: JSON.stringify({
        sessions: { deck_proj_w1: { enabled: true, mode: 'audit' } },
        rounds: 2,
        workflowDraft: { schemaVersion: 99, id: 'legacy-wf', nodes: [], edges: [] },
        workflowLibrary: [{ schemaVersion: 99, id: 'legacy-wf', nodes: [], edges: [] }],
        activeWorkflowId: 'legacy-wf',
        allowedExecutables: ['/usr/bin/env'],
      }),
    } as any);
    render(
      <P2pConfigPanel
        serverId="srv-1"
        scopeSession="deck_proj_brain"
        sessions={sessions}
        subSessions={subSessions}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flush();
    expect(screen.queryByTestId('p2p-tab-advanced')).toBeNull();
    expect(screen.queryByTestId('p2p-workflow-library-section')).toBeNull();
  });

  it('new sessions not in saved config default to disabled with audit mode', async () => {
    const savedConfig: P2pSavedConfig = {
      sessions: {}, // no prior config for any session
      rounds: 1,
    };
    getUserPrefMock.mockResolvedValue(JSON.stringify(savedConfig));

    const onSave = vi.fn();
    const onClose = vi.fn();

    renderPanel({ onSave, onClose });
    await flush();

    // Checkboxes should all be unchecked (enabled=false by default for new sessions)
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes.length).toBeGreaterThan(0);
    for (const cb of checkboxes) {
      expect(cb.checked).toBe(false);
    }

    // All selects should default to 'audit'
    const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
    for (const sel of selects) {
      expect(sel.value).toBe('audit');
    }
  });

  it('toggling a checkbox flips enabled state in saved config', async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    renderPanel({ onSave, onClose });
    await flush();

    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    // New sessions default to unchecked (enabled=false)
    expect(checkboxes[0].checked).toBe(false);

    // Check the first session (toggle from disabled to enabled)
    fireEvent.click(checkboxes[0]);
    expect(checkboxes[0].checked).toBe(true);

    const saveBtn = screen.getByText('settings_save');
    await act(async () => {
      fireEvent.click(saveBtn);
    });
    await flush();

    const cfg: P2pSavedConfig = onSave.mock.calls[0][0];
    const firstKey = Object.keys(cfg.sessions)[0];
    expect(cfg.sessions[firstKey].enabled).toBe(true);
  }, 15_000);

  it('ignores stale saved participants when enforcing the checkbox participant cap', async () => {
    const onSave = vi.fn();
    const staleSessions = Object.fromEntries(
      Array.from({ length: MAX_P2P_PARTICIPANTS - 1 }, (_, index) => [
        `deck_old_stale_${index}`,
        { enabled: true, mode: 'audit' },
      ]),
    );
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'p2p_session_config:srv-main:deck_proj_brain') {
        return JSON.stringify({ sessions: staleSessions, rounds: 3 });
      }
      return null;
    });

    renderPanel({
      onSave,
      subSessions: [
        { sessionName: 'deck_sub_abc', type: 'qwen', label: 'worker', state: 'running', parentSession: 'deck_proj_brain' },
        { sessionName: 'deck_sub_ghi', type: 'claude-code-sdk', label: 'analyst', state: 'running', parentSession: 'deck_proj_brain' },
        { sessionName: 'deck_sub_cli', type: 'codex', label: 'reviewer', state: 'running', parentSession: 'deck_proj_brain' },
      ],
    });
    await flush();

    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes).toHaveLength(2);

    fireEvent.click(checkboxes[0]);
    expect(checkboxes[0].checked).toBe(true);

    // Regression: before the cap counted stale saved entries, this second
    // click was rejected as if five participants were already selected.
    fireEvent.click(checkboxes[1]);
    expect(checkboxes[1].checked).toBe(true);
    expect(screen.queryByText(/P2P is limited/i)).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByText('settings_save'));
    });
    await flush();

    const cfg: P2pSavedConfig = onSave.mock.calls[0][0];
    expect(Object.keys(cfg.sessions).some((key) => key.startsWith('deck_old_stale_'))).toBe(false);
    expect(cfg.sessions.deck_proj_brain).toBeUndefined();
    expect(cfg.sessions.deck_sub_abc.enabled).toBe(true);
    expect(cfg.sessions.deck_sub_ghi.enabled).toBe(true);
  }, 15_000);

  it('changing rounds updates the config passed to onSave', async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    renderPanel({ onSave, onClose });
    await flush();

    // Click round button "5"
    const roundBtn5 = screen.getAllByRole('button').find((b) => b.textContent === '5');
    expect(roundBtn5).toBeDefined();
    fireEvent.click(roundBtn5!);

    const saveBtn = screen.getByText('settings_save');
    await act(async () => {
      fireEvent.click(saveBtn);
    });
    await flush();

    const cfg: P2pSavedConfig = onSave.mock.calls[0][0];
    expect(cfg.rounds).toBe(5);
  }, 15_000);

  it('persists config via saveUserPref on save', async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    renderPanel({ onSave, onClose });
    await flush();

    const saveBtn = screen.getByText('settings_save');
    await act(async () => {
      fireEvent.click(saveBtn);
    });
    await flush();

    expect(saveUserPrefMock).toHaveBeenCalledOnce();
    expect(saveUserPrefMock.mock.calls[0][0]).toBe('p2p_session_config:srv-main:deck_proj_brain');
    // Second arg should be a JSON string
    const jsonArg = saveUserPrefMock.mock.calls[0][1];
    expect(typeof jsonArg).toBe('string');
    const parsed = JSON.parse(jsonArg);
    expect(parsed).toHaveProperty('sessions');
    expect(parsed.rounds).toBe(1);
  });

  it('persists the saved config to the daemon authority path', async () => {
    const onPersistDaemonConfig = vi.fn().mockResolvedValue({ ok: true });
    renderPanel({ onPersistDaemonConfig });
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('settings_save'));
    });
    await flush();

    expect(onPersistDaemonConfig).toHaveBeenCalledOnce();
    expect(onPersistDaemonConfig.mock.calls[0][0]).toBe('deck_proj_brain');
    expect(onPersistDaemonConfig.mock.calls[0][1]).toHaveProperty('sessions');
    expect(onPersistDaemonConfig.mock.calls[0][1]).toHaveProperty('updatedAt');
  });

  it('keeps the panel open and shows a warning when server save succeeds but daemon save fails', async () => {
    const onClose = vi.fn();
    const onSave = vi.fn();
    const onPersistDaemonConfig = vi.fn().mockResolvedValue({ ok: false, error: 'persist_failed' });
    renderPanel({ onClose, onSave, onPersistDaemonConfig });
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('settings_save'));
    });
    await flush();

    expect(saveUserPrefMock).toHaveBeenCalledOnce();
    expect(onSave).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText(/local daemon copy failed to update/i)).toBeDefined();
  });

  it('keeps the panel open and shows an error when server save fails', async () => {
    const onClose = vi.fn();
    const onSave = vi.fn();
    const onPersistDaemonConfig = vi.fn().mockResolvedValue({ ok: true });
    saveUserPrefMock.mockRejectedValueOnce(new Error('server down'));
    renderPanel({ onClose, onSave, onPersistDaemonConfig });
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByText('settings_save'));
    });
    await flush();

    expect(onPersistDaemonConfig).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText(/failed to save team settings/i)).toBeDefined();
  });

  it('reloads panel state when the session P2P preference changes externally', async () => {
    let prefValue = JSON.stringify({
      sessions: {
        'deck_sub_abc': { enabled: false, mode: 'audit' },
      },
      rounds: 1,
    });
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'p2p_session_config:srv-main:deck_proj_brain') return prefValue;
      return null;
    });

    renderPanel();
    await flush();

    let checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes[0].checked).toBe(false);

    prefValue = JSON.stringify({
      sessions: {
        'deck_sub_abc': { enabled: true, mode: 'audit' },
      },
      rounds: 1,
    });
    window.dispatchEvent(new CustomEvent('imcodes:user-pref-changed', {
      detail: { key: 'p2p_session_config:srv-main:deck_proj_brain', value: prefValue },
    }));
    await flush();

    checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes[0].checked).toBe(true);
  });

  it('Save & Close button calls onClose after save completes', async () => {
    const onClose = vi.fn();

    renderPanel({ onClose });
    await flush();

    // R3 v2 PR-λ — The footer now exposes TWO save buttons. The
    // "Save & Close" variant preserves the original close-on-save
    // behaviour; the plain "Save" variant keeps the panel open so
    // the user can keep editing the workflow library.
    const saveAndCloseBtn = screen.getByTestId('p2p-save-and-close');
    await act(async () => {
      fireEvent.click(saveAndCloseBtn);
    });
    await flush();

    expect(onClose).toHaveBeenCalledOnce();
  });

  it('R3 v2 PR-λ — Save (keep open) button persists changes WITHOUT closing the panel', async () => {
    const onClose = vi.fn();
    const onSave = vi.fn();

    renderPanel({ onClose, onSave });
    await flush();

    const saveKeepOpen = screen.getByTestId('p2p-save-keep-open');
    await act(async () => {
      fireEvent.click(saveKeepOpen);
    });
    await flush();

    expect(onSave).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('uses per-session config key for different sessions', async () => {
    const onSave1 = vi.fn();
    const onSave2 = vi.fn();

    // Session 1
    const { unmount: u1 } = renderPanel({ activeSession: 'deck_proj_brain', onSave: onSave1 });
    await flush();
    expect(getUserPrefMock).toHaveBeenCalledWith('p2p_session_config:srv-main:deck_proj_brain', { strict: true });
    u1();
    cleanup();

    vi.clearAllMocks();
    getUserPrefMock.mockResolvedValue(null);
    saveUserPrefMock.mockResolvedValue(undefined);

    // Session 2 — different key
    renderPanel({ activeSession: 'deck_other_brain', onSave: onSave2 });
    await flush();
    expect(getUserPrefMock).toHaveBeenCalledWith('p2p_session_config:srv-main:deck_other_brain', { strict: true });
  });

  it('uses separate P2P config keys for the same session name on different servers', async () => {
    const { unmount } = renderPanel({ activeSession: 'deck_proj_brain', serverId: 'srv-one' });
    await flush();
    expect(getUserPrefMock).toHaveBeenCalledWith('p2p_session_config:srv-one:deck_proj_brain', { strict: true });
    unmount();
    cleanup();

    vi.clearAllMocks();
    getUserPrefMock.mockResolvedValue(null);
    saveUserPrefMock.mockResolvedValue(undefined);

    renderPanel({ activeSession: 'deck_proj_brain', serverId: 'srv-two' });
    await flush();
    expect(getUserPrefMock).toHaveBeenCalledWith('p2p_session_config:srv-two:deck_proj_brain', { strict: true });
    expect(getUserPrefMock).not.toHaveBeenCalledWith('p2p_session_config:srv-one:deck_proj_brain', { strict: true });
  });

  it('loads saved config from server for the active session', async () => {
    const savedConfig: P2pSavedConfig = {
      sessions: { 'deck_sub_abc': { enabled: true, mode: 'review' } },
      rounds: 2,
      extraPrompt: 'be concise',
    };
    getUserPrefMock.mockResolvedValue(JSON.stringify(savedConfig));

    renderPanel({ activeSession: 'deck_proj_brain' });
    await flush();

    // Rounds button "2" should be active (loaded from server config)
    const roundBtns = screen.getAllByRole('button').filter(b => b.textContent === '2');
    expect(roundBtns.length).toBeGreaterThan(0);
  });

  it('shows sdk sessions by default and switches to cli sessions on demand', async () => {
    renderPanel();
    await flush();

    expect(screen.queryByText('brain')).toBeNull();
    expect(screen.getByText('worker')).toBeDefined();
    expect(screen.queryByText('reviewer')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'CLI' }));

    expect(screen.getByText('reviewer')).toBeDefined();
    expect(screen.queryByText('brain')).toBeNull();
    expect(screen.queryByText('worker')).toBeNull();
  });

  it('preserves hidden sdk entries when saving from the cli filter', async () => {
    const onSave = vi.fn();
    renderPanel({ onSave });
    await flush();

    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.click(screen.getByRole('button', { name: 'CLI' }));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    await act(async () => {
      fireEvent.click(screen.getByText('settings_save'));
    });
    await flush();

    const cfg: P2pSavedConfig = onSave.mock.calls[0][0];
    expect(cfg.sessions['deck_proj_brain']).toBeUndefined();
    expect(cfg.sessions['deck_sub_cli']).toBeDefined();
    expect(cfg.sessions['deck_sub_cli'].enabled).toBe(true);
    expect(cfg.sessions['deck_sub_abc']).toBeDefined();
    expect(cfg.sessions['deck_sub_abc'].enabled).toBe(true);
  }, 15_000);

  it('manages shared custom combos from the combo tab', async () => {
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'p2p_custom_combos') return JSON.stringify(['audit>discuss']);
      return null;
    });

    renderPanel();
    await flush();

    fireEvent.click(screen.getByRole('button', { name: 'combo_label' }));
    expect(screen.getByText('mode_audit→mode_discuss')).toBeDefined();

    fireEvent.click(screen.getByText('+mode_brainstorm'));
    fireEvent.click(screen.getByText('+mode_review'));
    fireEvent.click(screen.getByText('✓'));

    expect(saveUserPrefMock).toHaveBeenCalledWith('p2p_custom_combos', JSON.stringify(['audit>discuss', 'brainstorm>review']));
  });

  it('deletes custom combos from the combo tab', async () => {
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'p2p_custom_combos') return JSON.stringify(['audit>discuss']);
      return null;
    });

    renderPanel();
    await flush();

    fireEvent.click(screen.getByRole('button', { name: 'combo_label' }));
    fireEvent.click(screen.getAllByText('×')[0]);

    expect(saveUserPrefMock).toHaveBeenCalledWith('p2p_custom_combos', JSON.stringify([]));
  });

  it('shares one P2P config GET across concurrent panel consumers', async () => {
    const savedConfig: P2pSavedConfig = { sessions: {}, rounds: 2 };
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'p2p_session_config:srv-main:deck_proj_brain') return JSON.stringify(savedConfig);
      return null;
    });

    renderPanel();
    renderPanel();
    await flush();

    expect(callsForPrefKey('p2p_session_config:srv-main:deck_proj_brain')).toHaveLength(1);
  });

  it('uses the warm P2P config cache when reopening the panel for the same root', async () => {
    const savedConfig: P2pSavedConfig = { sessions: {}, rounds: 2 };
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'p2p_session_config:srv-main:deck_proj_brain') return JSON.stringify(savedConfig);
      return null;
    });

    const first = renderPanel();
    await flush();
    first.unmount();
    renderPanel();
    await flush();

    expect(callsForPrefKey('p2p_session_config:srv-main:deck_proj_brain')).toHaveLength(1);
  });

  it('applies primary P2P preference events without refetching', async () => {
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'p2p_session_config:srv-main:deck_proj_brain') {
        return JSON.stringify({ sessions: { deck_sub_abc: { enabled: false, mode: 'audit' } }, rounds: 1 });
      }
      return null;
    });

    renderPanel();
    await flush();
    getUserPrefMock.mockClear();

    window.dispatchEvent(new CustomEvent('imcodes:user-pref-changed', {
      detail: {
        key: 'p2p_session_config:srv-main:deck_proj_brain',
        value: JSON.stringify({ sessions: { deck_sub_abc: { enabled: true, mode: 'audit' } }, rounds: 1 }),
      },
    }));
    await flush();

    expect(callsForPrefKey('p2p_session_config:srv-main:deck_proj_brain')).toHaveLength(0);
    expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(true);
  });

  it('migrates legacy P2P config into the scoped primary key once', async () => {
    const legacyConfig: P2pSavedConfig = { sessions: {}, rounds: 5 };
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'p2p_session_config') return JSON.stringify(legacyConfig);
      return null;
    });

    renderPanel();
    await flush();

    expect(callsForPrefKey('p2p_session_config:srv-main:deck_proj_brain')).toHaveLength(1);
    expect(callsForPrefKey('p2p_session_config:deck_proj_brain')).toHaveLength(1);
    expect(callsForPrefKey('p2p_session_config')).toHaveLength(1);
    expect(saveUserPrefMock).toHaveBeenCalledWith('p2p_session_config:srv-main:deck_proj_brain', JSON.stringify(legacyConfig));
  });

  it('does not let late P2P cache updates overwrite in-progress local edits', async () => {
    getUserPrefMock.mockImplementation(async (key: string) => {
      if (key === 'p2p_session_config:srv-main:deck_proj_brain') {
        return JSON.stringify({ sessions: {}, rounds: 1 });
      }
      return null;
    });
    const onSave = vi.fn();

    renderPanel({ onSave });
    await flush();

    fireEvent.click(screen.getAllByRole('button').find((button) => button.textContent === '5')!);
    window.dispatchEvent(new CustomEvent('imcodes:user-pref-changed', {
      detail: {
        key: 'p2p_session_config:srv-main:deck_proj_brain',
        value: JSON.stringify({ sessions: {}, rounds: 2 }),
      },
    }));
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByText('settings_save'));
    });
    await flush();

    expect(onSave.mock.calls[0][0].rounds).toBe(5);
  });

  // ── smart-p2p-upgrade tasks 9.5–9.7: capability gate + future schema ─────
  describe('execution routing daemon eligibility', () => {
    function renderExecTab(extra: {
      sessions?: any[];
      subSessions?: any[];
      activeSession?: string;
    } = {}) {
      // Enable routing globally so the template <select> is interactive.
      getUserPrefMock.mockImplementation(async (key: string) => {
        if (key === 'exec_routing.global.v1') return JSON.stringify({ enabled: true });
        return null;
      });
      const props = {
        sessions: extra.sessions ?? [
          { name: 'deck_proj_brain', agentType: 'claude-code-sdk', state: 'running', role: 'brain' },
        ],
        subSessions: extra.subSessions ?? [],
        activeSession: extra.activeSession ?? 'deck_proj_brain',
        serverId: 'srv-main',
        initialTab: 'execution' as const,
        onClose: vi.fn(),
        onSave: vi.fn(),
        daemonCapabilitySource: undefined,
      };
      return render(<P2pConfigPanel {...(props as any)} />);
    }

    it('lists a daemon-eligible sub-session as a selectable option and excludes the brain', async () => {
      renderExecTab({
        subSessions: [
          { sessionName: 'deck_sub_ok', type: 'codex-sdk', label: 'okworker', state: 'idle', parentSession: 'deck_proj_brain', ccPresetId: 'fast', modelDisplay: 'gpt-5.4', executionTemplateEligible: true },
        ],
      });
      await flush();
      const select = screen.getByTestId('exec-routing-template') as HTMLSelectElement;
      const options = Array.from(select.querySelectorAll('option'));
      const ok = options.find((o) => o.value === 'deck_sub_ok');
      expect(ok).toBeDefined();
      expect(ok!.disabled).toBe(false);
      expect(ok!.textContent).toBe('okworker · codex-sdk · fast · gpt-5.4');
      // The orchestrator/brain session is never offered as a template.
      expect(options.some((o) => o.value === 'deck_proj_brain')).toBe(false);
    });

    it('shows qwen preset and model metadata in execution template options', async () => {
      renderExecTab({
        subSessions: [
          {
            sessionName: 'deck_sub_qwen',
            type: 'qwen',
            label: 'Qw1',
            state: 'idle',
            parentSession: 'deck_proj_brain',
            executionTemplateEligible: true,
            ccPresetId: 'MiniMax',
            qwenModel: 'MiniMax-M2.7',
          },
        ],
      });
      await flush();
      const select = screen.getByTestId('exec-routing-template') as HTMLSelectElement;
      const opt = Array.from(select.querySelectorAll('option')).find((o) => o.value === 'deck_sub_qwen');
      expect(opt?.textContent).toBe('Qw1 · qwen · MiniMax · MiniMax-M2.7');
    });

    it('renders a daemon-ineligible sub-session as a DISABLED option (not hidden)', async () => {
      renderExecTab({
        subSessions: [
          { sessionName: 'deck_sub_no', type: 'codex-sdk', label: 'badworker', state: 'idle', parentSession: 'deck_proj_brain', executionTemplateEligible: false, executionTemplateIneligibleReason: 'template_ineligible' },
        ],
      });
      await flush();
      const select = screen.getByTestId('exec-routing-template') as HTMLSelectElement;
      const opt = Array.from(select.querySelectorAll('option')).find((o) => o.value === 'deck_sub_no');
      // The ineligible session is rendered (not silently hidden) but disabled,
      // so the user can see it exists and is not selectable. (The reason code is
      // localized into the option label at runtime; the test translator does not
      // interpolate, so we assert the structural disabled state here.)
      expect(opt).toBeDefined();
      expect(opt!.disabled).toBe(true);
    });

    it('excludes the current calling session from the template options', async () => {
      renderExecTab({
        activeSession: 'deck_sub_self',
        subSessions: [
          { sessionName: 'deck_sub_self', type: 'codex-sdk', label: 'self', state: 'idle', parentSession: 'deck_proj_brain', executionTemplateEligible: true },
          { sessionName: 'deck_sub_other', type: 'codex-sdk', label: 'other', state: 'idle', parentSession: 'deck_proj_brain', executionTemplateEligible: true },
        ],
      });
      await flush();
      const select = screen.getByTestId('exec-routing-template') as HTMLSelectElement;
      const values = Array.from(select.querySelectorAll('option')).map((o) => o.value);
      expect(values).not.toContain('deck_sub_self');
      expect(values).toContain('deck_sub_other');
    });

    it('hides structural main-session ineligible rows instead of rendering multiple disabled brain options', async () => {
      renderExecTab({
        sessions: [
          { name: 'deck_proj_brain', agentType: 'claude-code-sdk', state: 'running', role: 'brain', project: 'proj-a', executionTemplateEligible: false, executionTemplateIneligibleReason: 'template_main_forbidden' },
          { name: 'deck_other_brain', agentType: 'claude-code-sdk', state: 'running', role: 'brain', project: 'proj-a', executionTemplateEligible: false, executionTemplateIneligibleReason: 'template_main_forbidden' },
          { name: 'deck_third_brain', agentType: 'codex-sdk', state: 'running', role: 'brain', project: 'proj-a', executionTemplateEligible: false, executionTemplateIneligibleReason: 'template_main_forbidden' },
        ],
      });
      await flush();
      const select = screen.getByTestId('exec-routing-template') as HTMLSelectElement;
      const options = Array.from(select.querySelectorAll('option'));
      expect(options.some((o) => o.value === 'deck_other_brain')).toBe(false);
      expect(options.some((o) => o.value === 'deck_third_brain')).toBe(false);
      expect(options.some((o) => o.textContent?.includes('brain'))).toBe(false);
    });

    it('hides main worker sessions even when daemon marks them eligible', async () => {
      renderExecTab({
        sessions: [
          { name: 'deck_proj_brain', agentType: 'claude-code-sdk', state: 'running', role: 'brain', project: 'proj-a' },
          { name: 'deck_proj_worker', agentType: 'codex-sdk', state: 'running', role: 'worker', project: 'proj-a', executionTemplateEligible: true },
          { name: 'deck_other_worker', agentType: 'codex-sdk', state: 'running', role: 'worker', project: 'proj-b', executionTemplateEligible: true },
          { name: 'deck_proj_blocked', agentType: 'codex-sdk', state: 'running', role: 'worker', project: 'proj-a', executionTemplateEligible: false, executionTemplateIneligibleReason: 'template_ineligible' },
        ],
      });
      await flush();
      const select = screen.getByTestId('exec-routing-template') as HTMLSelectElement;
      const options = Array.from(select.querySelectorAll('option'));
      expect(options.some((o) => o.value === 'deck_proj_worker')).toBe(false);
      expect(options.some((o) => o.value === 'deck_other_worker')).toBe(false);
      expect(options.some((o) => o.value === 'deck_proj_blocked')).toBe(false);
    });

    it('excludes execution-clone sub-sessions from template options', async () => {
      renderExecTab({
        subSessions: [
          { sessionName: 'deck_sub_clone', type: 'codex-sdk', label: 'clone', state: 'idle', parentSession: 'deck_proj_brain', executionCloneKind: 'execution_clone', parentRunId: 'run-abc', executionTemplateEligible: true },
          { sessionName: 'deck_sub_worker', type: 'codex-sdk', label: 'worker', state: 'idle', parentSession: 'deck_proj_brain', executionTemplateEligible: true },
        ],
      });
      await flush();
      const select = screen.getByTestId('exec-routing-template') as HTMLSelectElement;
      const values = Array.from(select.querySelectorAll('option')).map((o) => o.value);
      expect(values).not.toContain('deck_sub_clone');
      expect(values).toContain('deck_sub_worker');
    });
  });

  describe('participant model & effort badge display', () => {
    it('shows effective model and non-duplicate effort for main and sub-sessions, omitting empty badges', async () => {
      render(
          <P2pConfigPanel
          sessions={[
            {
              name: 'deck_proj_w1',
              agentType: 'claude-code-sdk',
              state: 'running',
              role: 'worker',
              project: 'proj-a',
              activeModel: 'claude-sonnet-4-6',
              requestedModel: 'claude-opus-4-6',
              effort: 'high',
            },
          ]}
          subSessions={[
            {
              sessionName: 'deck_sub_ag',
              type: 'agy-sdk',
              label: 'ag-low',
              state: 'idle',
              parentSession: 'deck_proj_w1',
              requestedModel: 'gemini-4-hydrogen-low',
              effort: 'low',
            },
            {
              sessionName: 'deck_sub_codex',
              type: 'codex-sdk',
              label: 'cx',
              state: 'idle',
              parentSession: 'deck_proj_w1',
              modelDisplay: 'gpt-5.4-codex',
              effort: 'auto',
            },
            {
              sessionName: 'deck_sub_qwen',
              type: 'qwen',
              label: 'qw',
              state: 'idle',
              parentSession: 'deck_proj_w1',
              qwenModel: 'qwen3-coder-plus',
            },
            {
              sessionName: 'deck_sub_nomodel',
              type: 'codex-sdk',
              label: 'no-model-sub',
              state: 'idle',
              parentSession: 'deck_proj_w1',
            },
          ]}
          onClose={vi.fn()}
          onSave={vi.fn()}

        />,
      );
      await flush();

      // Main session: activeModel wins over requestedModel + non-duplicate effort
      const workerModel = screen.getByTestId('p2p-agent-model-deck_proj_w1');
      expect(workerModel.textContent).toBe('claude-sonnet-4-6 · high');
      expect(workerModel.getAttribute('title')).toBe('claude-sonnet-4-6 · high');

      // Sub-session: model already ends with -low -> do NOT duplicate "· low"
      const agModel = screen.getByTestId('p2p-agent-model-deck_sub_ag');
      expect(agModel.textContent).toBe('gemini-4-hydrogen-low');

      // Sub-session: effort=auto is omitted
      const codexModel = screen.getByTestId('p2p-agent-model-deck_sub_codex');
      expect(codexModel.textContent).toBe('gpt-5.4-codex');

      // Sub-session: qwenModel fallback works
      const qwenModel = screen.getByTestId('p2p-agent-model-deck_sub_qwen');
      expect(qwenModel.textContent).toBe('qwen3-coder-plus');

      // Sub-session with no model metadata: card renders, no empty model badge rendered
      expect(screen.getByText('no-model-sub')).toBeTruthy();
      expect(screen.queryByTestId('p2p-agent-model-deck_sub_nomodel')).toBeNull();
    });
  });
});
