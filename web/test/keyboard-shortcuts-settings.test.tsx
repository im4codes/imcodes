/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { SettingsPage } from '../src/pages/SettingsPage.js';
import { KeyboardShortcutsSection } from '../src/components/KeyboardShortcutsSection.js';
import { KEYBOARD_SHORTCUTS_PREF_KEY } from '../src/keyboard-shortcuts.js';
import { DEFAULT_PUSH_NOTIFICATION_TYPES } from '@shared/push-notifications.js';

const apiFetchMock = vi.fn();
const getUserPrefMock = vi.fn();
const saveUserPrefMock = vi.fn();

vi.mock('../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  getUserPref: (...args: unknown[]) => getUserPrefMock(...args),
  saveUserPref: (...args: unknown[]) => saveUserPrefMock(...args),
  passwordChange: vi.fn(),
  passkeyVerifyBegin: vi.fn(),
  passwordSetupDirect: vi.fn(),
  passwordSetupWithPasskey: vi.fn(),
  updateDisplayName: vi.fn(),
}));

vi.mock('../src/components/PasskeyManager.js', () => ({
  PasskeyManager: () => <div data-testid="passkey-manager" />,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const dict: Record<string, string> = {
        'settings.title': 'Settings',
        'settings.back': '← Back',
        'settings.tab_profile': 'Profile',
        'settings.tab_notifications': 'Notifications',
        'settings.tab_security': 'Security',
        'settings.tab_shortcuts': 'Shortcuts',
        'settings.tab_guide': 'User Guide',
        'settings.shortcuts.title': 'Keyboard Shortcuts',
        'settings.shortcuts.desc': 'Customize desktop navigation shortcuts.',
        'settings.shortcuts.secondary_desc': 'Primary and Secondary bindings per action.',
        'settings.shortcuts.platform_mac': 'macOS defaults',
        'settings.shortcuts.platform_other': 'Windows / Linux defaults',
        'settings.shortcuts.slot_primary': 'Primary',
        'settings.shortcuts.slot_secondary': 'Secondary',
        'settings.shortcuts.reset_all': 'Reset all',
        'settings.shortcuts.clear': 'Clear',
        'settings.shortcuts.reset': 'Reset',
        'settings.shortcuts.unassigned': 'Not set',
        'settings.shortcuts.recording_prompt': 'Press shortcut…',
        'settings.shortcuts.record_modifiers': 'Record',
        'settings.shortcuts.recording_modifiers_prompt': 'Press modifiers…',
        'settings.shortcuts.record_aria': 'Record shortcut for {{action}}',
        'settings.shortcuts.record_slot_aria': 'Record {{slot}} shortcut for {{action}}',
        'settings.shortcuts.clear_slot_aria': 'Clear {{slot}} shortcut for {{action}}',
        'settings.shortcuts.reset_slot_aria': 'Reset {{slot}} shortcut for {{action}}',
        'settings.shortcuts.modifier_required': 'Use a modifier key (Cmd, Ctrl, or Alt) or a function key (F1–F24).',
        'settings.shortcuts.reassigned_notice': 'Assigned shortcut and cleared conflicting binding from “{{action}}”.',
        'settings.shortcuts.conflict_warning': 'Conflicts with: {{actions}}',
        'settings.shortcuts.hint': 'Press Esc to cancel recording.',
        'settings.shortcuts.actions.server_prev.title': 'Previous Server',
        'settings.shortcuts.actions.server_prev.desc': 'Switch up',
        'settings.shortcuts.actions.server_next.title': 'Next Server',
        'settings.shortcuts.actions.server_next.desc': 'Switch down',
        'settings.shortcuts.actions.tab_prev.title': 'Previous Tab',
        'settings.shortcuts.actions.tab_prev.desc': 'Switch left',
        'settings.shortcuts.actions.tab_next.title': 'Next Tab',
        'settings.shortcuts.actions.tab_next.desc': 'Switch right',
        'settings.shortcuts.actions.subsession_close_all.title': 'Return to Main Window',
        'settings.shortcuts.actions.subsession_close_all.desc': 'Minimize open windows that support minimizing (sub-sessions, Remote Desktop, Desktop Wall) and close other floating overlays',
        'settings.shortcuts.actions.toggle_task_mode.title': 'Toggle Task Mode / Workspace',
        'settings.shortcuts.actions.toggle_task_mode.desc': 'Switch between Global Task Mode and the main Workspace view',
        'settings.shortcuts.actions.toggle_remote_desktop.title': 'Toggle Current Server Remote Desktop',
        'settings.shortcuts.actions.toggle_remote_desktop.desc': 'Open or minimize the active server remote desktop window and return to the workspace',
        'settings.shortcuts.subsession_quick.title': 'Sub-session Quick Shortcuts',
        'settings.shortcuts.subsession_quick.desc': 'Choose modifiers for 1–9 open or minimize.',
        'settings.shortcuts.subsession_quick.open_label': 'Toggle sub-session #',
        'settings.shortcuts.subsession_quick.modifiers_aria': 'Sub-session quick shortcut modifier keys',
        'settings.shortcuts.subsession_quick.min_one_hint': 'Keep at least one modifier key selected.',
        'settings.shortcuts.subsession_quick.reset_aria': 'Reset sub-session quick shortcut modifiers',
        'settings.shortcuts.subsession_quick.record_aria': 'Record sub-session quick shortcut modifier combination',
        'settings.shortcuts.task_pair_split.title': 'Task Pair Split View Shortcuts',
        'settings.shortcuts.task_pair_split.desc': 'Choose modifiers for 1–9 split view toggle.',
        'settings.shortcuts.task_pair_split.open_label': 'Toggle split view for task #',
        'settings.shortcuts.task_pair_split.modifiers_aria': 'Task pair split view shortcut modifier keys',
        'settings.shortcuts.task_pair_split.reset_aria': 'Reset task pair split view shortcut modifiers',
        'settings.shortcuts.task_pair_split.record_aria': 'Record task pair split view shortcut modifier combination',
        'settings.shortcuts.main_tab_quick.title': 'Main Tab Quick Switch Shortcuts',
        'settings.shortcuts.main_tab_quick.desc': 'Choose modifiers for 1–9 main tab switch.',
        'settings.shortcuts.main_tab_quick.open_label': 'Switch to main tab #',
        'settings.shortcuts.main_tab_quick.modifiers_aria': 'Main tab quick switch shortcut modifier keys',
        'settings.shortcuts.main_tab_quick.reset_aria': 'Reset main tab quick switch shortcut modifiers',
        'settings.shortcuts.main_tab_quick.record_aria': 'Record main tab quick switch shortcut modifier combination',
        'settings.shortcuts.server_quick.title': 'Server Quick Switch Shortcuts',
        'settings.shortcuts.server_quick.desc': 'Choose modifiers for 1–9 server quick switch.',
        'settings.shortcuts.server_quick.open_label': 'Switch to server #',
        'settings.shortcuts.server_quick.modifiers_aria': 'Server quick switch shortcut modifier keys',
        'settings.shortcuts.server_quick.reset_aria': 'Reset server quick switch shortcut modifiers',
        'settings.shortcuts.server_quick.record_aria': 'Record server quick switch shortcut modifier combination',
        'settings.shortcuts.mac_voice.title': 'Mac App Inline Voice Input',
        'settings.shortcuts.mac_voice.desc': 'Double-tap modifier key to dictate directly inside composer.',
        'settings.shortcuts.mac_voice.trigger_label': 'Double-tap shortcut',
        'settings.shortcuts.mac_voice.modifiers_aria': 'Double-tap modifier key for Mac inline voice input',
        'settings.shortcuts.mac_voice.disabled': 'Disabled',
        'settings.shortcuts.mac_voice.reset_aria': 'Reset Mac inline voice double-tap modifier',
      };
      let out = dict[key] ?? key;
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          out = out.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v));
        }
      }
      return out;
    },
  }),
}));

describe('SettingsPage shortcuts tab & interactive key recorder', () => {
  beforeEach(() => {
    localStorage.clear();
    apiFetchMock.mockReset().mockResolvedValue({
      ok: true,
      types: DEFAULT_PUSH_NOTIFICATION_TYPES,
    });
    getUserPrefMock.mockReset().mockResolvedValue(null);
    saveUserPrefMock.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it('exposes the Shortcuts tab in SettingsPage and renders macOS defaults when isMacOverride=true', () => {
    render(
      <SettingsPage
        displayName="Ada"
        username="ada"
        hasPassword={true}
        onBack={vi.fn()}
        onDisplayNameChanged={vi.fn()}
        onUserAuthUpdated={vi.fn()}
      />,
    );

    const shortcutsTab = screen.getByRole('tab', { name: 'Shortcuts' });
    fireEvent.click(shortcutsTab);

    expect(screen.getByTestId('keyboard-shortcuts-card')).toBeDefined();
    expect(screen.getByText('Previous Server')).toBeDefined();
    expect(screen.getByText('Next Server')).toBeDefined();
    expect(screen.getByText('Previous Tab')).toBeDefined();
    expect(screen.getByText('Next Tab')).toBeDefined();
    expect(screen.getByText('Return to Main Window')).toBeDefined();
    expect(screen.getByText('Toggle Task Mode / Workspace')).toBeDefined();
    expect(screen.getByText('Toggle Current Server Remote Desktop')).toBeDefined();

    cleanup();
    render(<KeyboardShortcutsSection isMacOverride={true} />);
    expect(screen.getByText('macOS defaults')).toBeDefined();
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('⌥');
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('I');
    expect(screen.getByTestId('shortcut-record-serverNext').textContent).toContain('⌥');
    expect(screen.getByTestId('shortcut-record-serverNext').textContent).toContain('K');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('⌥');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('J');
    expect(screen.getByTestId('shortcut-record-tabNext').textContent).toContain('⌥');
    expect(screen.getByTestId('shortcut-record-tabNext').textContent).toContain('L');
    expect(screen.getByTestId('shortcut-record-subSessionCloseAll').textContent).toContain('⌃');
    expect(screen.getByTestId('shortcut-record-subSessionCloseAll').textContent).toContain('0');
    expect(screen.getByTestId('shortcut-record-subSessionCloseAll-secondary').textContent).toContain('Not set');
    expect(screen.getByTestId('shortcut-record-toggleTaskMode').textContent).toContain('⌃');
    expect(screen.getByTestId('shortcut-record-toggleTaskMode').textContent).toContain('⇧');
    expect(screen.getByTestId('shortcut-record-toggleTaskMode').textContent).toContain('T');
    expect(screen.getByTestId('shortcut-record-toggleTaskMode-secondary').textContent).toContain('Not set');
    expect(screen.getByTestId('shortcut-record-toggleRemoteDesktop').textContent).toContain('⌃');
    expect(screen.getByTestId('shortcut-record-toggleRemoteDesktop').textContent).toContain('⇧');
    expect(screen.getByTestId('shortcut-record-toggleRemoteDesktop').textContent).toContain('D');
    expect(screen.getByTestId('shortcut-record-toggleRemoteDesktop-secondary').textContent).toContain('Not set');
    // macOS secondary defaults preserve Ctrl+W/S/A/D
    expect(screen.getByTestId('shortcut-record-serverPrev-secondary').textContent).toContain('⌃');
    expect(screen.getByTestId('shortcut-record-serverPrev-secondary').textContent).toContain('W');
    expect(screen.getByTestId('shortcut-record-serverNext-secondary').textContent).toContain('⌃');
    expect(screen.getByTestId('shortcut-record-serverNext-secondary').textContent).toContain('S');
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('⌃');
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('A');
    expect(screen.getByTestId('shortcut-record-tabNext-secondary').textContent).toContain('⌃');
    expect(screen.getByTestId('shortcut-record-tabNext-secondary').textContent).toContain('D');
    const resetTabPrev = screen.getByTestId('shortcut-reset-tabPrev') as HTMLButtonElement;
    expect(resetTabPrev.disabled).toBe(true);
    expect((screen.getByTestId('shortcut-reset-tabPrev-secondary') as HTMLButtonElement).disabled).toBe(true);

    // Clearing ONLY secondary Ctrl+A on macOS leaves primary ⌥J intact and persists across reload without resurrecting Ctrl+A
    fireEvent.click(screen.getByTestId('shortcut-clear-tabPrev-secondary'));
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('Not set');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('⌥');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('J');
    expect((screen.getByTestId('shortcut-clear-tabPrev-secondary') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('shortcut-reset-tabPrev-secondary') as HTMLButtonElement).disabled).toBe(false);
    const macStored = JSON.parse(localStorage.getItem(`rcc_sync_${KEYBOARD_SHORTCUTS_PREF_KEY}`) ?? '{}');
    expect(macStored.v).toEqual({ secondary: { tabPrev: null } });

    cleanup();
    render(<KeyboardShortcutsSection isMacOverride={true} />);
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('Not set');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('⌥');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('J');

    // Resetting secondary tabPrev restores ⌃A
    fireEvent.click(screen.getByTestId('shortcut-reset-tabPrev-secondary'));
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('⌃');
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('A');

    // Clearing primary tabPrev leaves secondary ⌃A intact
    fireEvent.click(screen.getByTestId('shortcut-clear-tabPrev'));
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('Not set');
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('⌃');
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('A');
    fireEvent.click(screen.getByTestId('shortcut-reset-tabPrev'));

    // Explicitly overriding tabPrev to Meta+ArrowLeft persists as a custom override
    fireEvent.click(screen.getByTestId('shortcut-record-tabPrev'));
    fireEvent.keyDown(document, { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true });
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('⌘');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('←');
    expect((screen.getByTestId('shortcut-reset-tabPrev') as HTMLButtonElement).disabled).toBe(false);

    // Re-recording Option+j (even as macOS dead-key/Option glyph) matches macOS default and clears the override
    fireEvent.click(screen.getByTestId('shortcut-record-tabPrev'));
    fireEvent.keyDown(document, { key: 'Dead', code: 'KeyJ', altKey: true });
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('⌥');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('J');
    expect((screen.getByTestId('shortcut-reset-tabPrev') as HTMLButtonElement).disabled).toBe(true);
  });

  it('records custom shortcut via keydown, handles Esc cancel, rejects plain typing key, clears conflicts, and persists via useSyncedPreference', () => {
    render(<KeyboardShortcutsSection isMacOverride={false} />);
    expect(screen.getByText('Windows / Linux defaults')).toBeDefined();
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('Alt');
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('I');
    expect(screen.getByTestId('shortcut-record-serverNext').textContent).toContain('Alt');
    expect(screen.getByTestId('shortcut-record-serverNext').textContent).toContain('K');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('Alt');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('J');
    expect(screen.getByTestId('shortcut-record-tabNext').textContent).toContain('Alt');
    expect(screen.getByTestId('shortcut-record-tabNext').textContent).toContain('L');
    expect(screen.getByTestId('shortcut-record-subSessionCloseAll').textContent).toContain('Ctrl');
    expect(screen.getByTestId('shortcut-record-subSessionCloseAll').textContent).toContain('0');
    expect(screen.getByTestId('shortcut-record-toggleTaskMode').textContent).toContain('Ctrl');
    expect(screen.getByTestId('shortcut-record-toggleTaskMode').textContent).toContain('Shift');
    expect(screen.getByTestId('shortcut-record-toggleTaskMode').textContent).toContain('T');
    expect(screen.getByTestId('shortcut-record-toggleRemoteDesktop').textContent).toContain('Ctrl');
    expect(screen.getByTestId('shortcut-record-toggleRemoteDesktop').textContent).toContain('Shift');
    expect(screen.getByTestId('shortcut-record-toggleRemoteDesktop').textContent).toContain('D');
    // Windows / Linux secondary defaults are unassigned
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('Not set');
    expect((screen.getByTestId('shortcut-clear-tabPrev-secondary') as HTMLButtonElement).disabled).toBe(true);

    // Recording a custom 2nd combo on Windows/Linux secondary slot
    const tabPrevSecondaryBtn = screen.getByTestId('shortcut-record-tabPrev-secondary');
    fireEvent.click(tabPrevSecondaryBtn);
    fireEvent.keyDown(document, { key: 'ArrowLeft', code: 'ArrowLeft', ctrlKey: true });
    expect(tabPrevSecondaryBtn.textContent).toContain('Ctrl');
    expect(tabPrevSecondaryBtn.textContent).toContain('←');

    // Assigning Ctrl+ArrowLeft to tabNext-secondary clears tabPrev-secondary without error
    fireEvent.click(screen.getByTestId('shortcut-record-tabNext-secondary'));
    fireEvent.keyDown(document, { key: 'ArrowLeft', code: 'ArrowLeft', ctrlKey: true });
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('Not set');
    expect(screen.getByTestId('shortcut-record-tabNext-secondary').textContent).toContain('Ctrl');
    expect(screen.getByTestId('shortcut-record-tabNext-secondary').textContent).toContain('←');
    fireEvent.click(screen.getByTestId('shortcuts-reset-all'));

    // Start recording tabPrev -> press Escape to cancel without mutating
    const tabPrevBtn = screen.getByTestId('shortcut-record-tabPrev');
    fireEvent.click(tabPrevBtn);
    expect(tabPrevBtn.getAttribute('data-shortcut-recording')).toBe('true');
    expect(screen.getByText('Press shortcut…')).toBeDefined();

    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });
    expect(tabPrevBtn.getAttribute('data-shortcut-recording')).toBeNull();
    expect(tabPrevBtn.textContent).toContain('Alt');
    expect(tabPrevBtn.textContent).toContain('J');

    // Start recording tabPrev -> bare modifier ignored, plain letter rejected with hint, then Alt+Shift+k accepted
    fireEvent.click(tabPrevBtn);
    fireEvent.keyDown(document, { key: 'Control', code: 'ControlLeft', ctrlKey: true });
    expect(tabPrevBtn.getAttribute('data-shortcut-recording')).toBe('true');

    fireEvent.keyDown(document, { key: 'a', code: 'KeyA' });
    expect(screen.getByTestId('shortcuts-status-notice').textContent).toContain('Use a modifier key');
    expect(tabPrevBtn.getAttribute('data-shortcut-recording')).toBe('true');

    fireEvent.keyDown(document, { key: 'k', code: 'KeyK', altKey: true, shiftKey: true });
    expect(tabPrevBtn.getAttribute('data-shortcut-recording')).toBeNull();
    expect(tabPrevBtn.textContent).toContain('Alt');
    expect(tabPrevBtn.textContent).toContain('Shift');
    expect(tabPrevBtn.textContent).toContain('K');

    const stored = JSON.parse(localStorage.getItem(`rcc_sync_${KEYBOARD_SHORTCUTS_PREF_KEY}`) ?? '{}');
    expect(stored.v).toEqual({ tabPrev: 'Alt+Shift+k' });
    expect(saveUserPrefMock).toHaveBeenCalledWith(
      KEYBOARD_SHORTCUTS_PREF_KEY,
      expect.stringContaining('"tabPrev":"Alt+Shift+k"'),
      expect.anything(),
    );

    // Assigning Alt+Shift+k to tabNext clears conflicting tabPrev and notices user
    const tabNextBtn = screen.getByTestId('shortcut-record-tabNext');
    fireEvent.click(tabNextBtn);
    fireEvent.keyDown(document, { key: 'k', code: 'KeyK', altKey: true, shiftKey: true });
    expect(tabNextBtn.textContent).toContain('K');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('Not set');
    expect(screen.getByTestId('shortcuts-status-notice').textContent).toContain('Previous Tab');

    // Single reset restores tabPrev to Windows/Linux default (Alt+J)
    fireEvent.click(screen.getByTestId('shortcut-reset-tabPrev'));
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('Alt');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('J');

    // Clear serverPrev disables it
    fireEvent.click(screen.getByTestId('shortcut-clear-serverPrev'));
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('Not set');

    // Reset all restores everything to Windows/Linux platform defaults (Alt+I/K/J/L)
    fireEvent.click(screen.getByTestId('shortcuts-reset-all'));
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('Alt');
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('I');
    expect(screen.getByTestId('shortcut-record-serverNext').textContent).toContain('Alt');
    expect(screen.getByTestId('shortcut-record-serverNext').textContent).toContain('K');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('Alt');
    expect(screen.getByTestId('shortcut-record-tabPrev').textContent).toContain('J');
    expect(screen.getByTestId('shortcut-record-tabNext').textContent).toContain('Alt');
    expect(screen.getByTestId('shortcut-record-tabNext').textContent).toContain('L');
    expect(screen.getByTestId('shortcut-record-tabNext-secondary').textContent).toContain('Not set');
  });

  it('records Ctrl+Shift++ and bare/Shift navigation keys, rejects Shift+typing, and retains bindings across reload', () => {
    render(<KeyboardShortcutsSection isMacOverride={false} />);

    // Reject Shift+letter as normal typing
    const tabNextBtn = screen.getByTestId('shortcut-record-tabNext');
    fireEvent.click(tabNextBtn);
    fireEvent.keyDown(document, { key: 'A', code: 'KeyA', shiftKey: true });
    expect(screen.getByTestId('shortcuts-status-notice').textContent).toContain('Use a modifier key');
    expect(tabNextBtn.getAttribute('data-shortcut-recording')).toBe('true');

    // Capture Ctrl+Shift++ -> canonicalized, persisted, rendered as Ctrl / Shift / +
    fireEvent.keyDown(document, { key: '+', code: 'Equal', ctrlKey: true, shiftKey: true });
    expect(tabNextBtn.getAttribute('data-shortcut-recording')).toBeNull();
    expect(tabNextBtn.textContent).toContain('Ctrl');
    expect(tabNextBtn.textContent).toContain('Shift');
    expect(tabNextBtn.textContent).toContain('+');

    // Capture bare Home and Shift+PageDown for serverPrev / serverNext
    const serverPrevBtn = screen.getByTestId('shortcut-record-serverPrev');
    fireEvent.click(serverPrevBtn);
    fireEvent.keyDown(document, { key: 'Home', code: 'Home' });
    expect(serverPrevBtn.textContent).toContain('Home');

    const serverNextBtn = screen.getByTestId('shortcut-record-serverNext');
    fireEvent.click(serverNextBtn);
    fireEvent.keyDown(document, { key: 'PageDown', code: 'PageDown', shiftKey: true });
    expect(serverNextBtn.textContent).toContain('Shift');
    expect(serverNextBtn.textContent).toContain('PgDn');

    const stored = JSON.parse(localStorage.getItem(`rcc_sync_${KEYBOARD_SHORTCUTS_PREF_KEY}`) ?? '{}');
    expect(stored.v).toEqual({
      tabNext: 'Ctrl+Shift+Plus',
      serverPrev: 'Home',
      serverNext: 'Shift+PageDown',
    });

    // Simulate reload: unmount and remount KeyboardShortcutsSection, assert persisted keycaps survive intact
    cleanup();
    render(<KeyboardShortcutsSection isMacOverride={false} />);
    const reloadedTabNext = screen.getByTestId('shortcut-record-tabNext');
    expect(reloadedTabNext.textContent).toContain('Ctrl');
    expect(reloadedTabNext.textContent).toContain('Shift');
    expect(reloadedTabNext.textContent).toContain('+');
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('Home');
    expect(screen.getByTestId('shortcut-record-serverNext').textContent).toContain('PgDn');
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('Not set');
  });

  it('reassigned duplicate across macOS primary & secondary slots clears conflicting non-null default cleanly', () => {
    render(<KeyboardShortcutsSection isMacOverride={true} />);
    // Assign Ctrl+a (tabPrev secondary default on macOS) onto serverPrev primary -> clears tabPrev secondary to null cleanly
    fireEvent.click(screen.getByTestId('shortcut-record-serverPrev'));
    fireEvent.keyDown(document, { key: 'a', code: 'KeyA', ctrlKey: true });
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('⌃');
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('A');
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('Not set');

    cleanup();
    render(<KeyboardShortcutsSection isMacOverride={true} />);
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('⌃');
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('A');
    expect(screen.getByTestId('shortcut-record-tabPrev-secondary').textContent).toContain('Not set');
  });

  it('configures multi-modifier combinations for sub-session digit shortcuts, prevents empty set, persists, and resets', () => {
    render(<KeyboardShortcutsSection isMacOverride={false} />);

    const ctrlBtn = screen.getByTestId('subsession-mod-ctrl') as HTMLButtonElement;
    const altBtn = screen.getByTestId('subsession-mod-alt') as HTMLButtonElement;
    const shiftBtn = screen.getByTestId('subsession-mod-shift') as HTMLButtonElement;
    const resetAllBtn = screen.getByTestId('shortcuts-reset-all') as HTMLButtonElement;

    // Default: only Alt active, disabled as last modifier, preview shows Alt + 1–9 (no static + 0 preview)
    expect(altBtn.getAttribute('aria-pressed')).toBe('true');
    expect(altBtn.disabled).toBe(true);
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('false');
    expect(resetAllBtn.disabled).toBe(true);
    expect(screen.queryByTestId('subsession-mod-reset')).toBeNull();
    expect(screen.getByTestId('subsession-quick-preview-open').textContent).toContain('Alt');
    expect(screen.getByTestId('subsession-quick-preview-open').textContent).toContain('1–9');
    expect(screen.queryByTestId('subsession-quick-preview-close')).toBeNull();

    // Toggle Ctrl on -> Ctrl + Alt active; now Alt is unlocked
    fireEvent.click(ctrlBtn);
    expect(altBtn.getAttribute('aria-pressed')).toBe('true');
    expect(altBtn.disabled).toBe(false);
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('true');
    expect(resetAllBtn.disabled).toBe(false);
    expect(screen.getByTestId('subsession-mod-reset')).toBeTruthy();

    // Uncheck Alt -> only Ctrl active (Ctrl is now locked last)
    fireEvent.click(altBtn);
    expect(altBtn.getAttribute('aria-pressed')).toBe('false');
    expect(ctrlBtn.getAttribute('aria-pressed')).toBe('true');
    expect(ctrlBtn.disabled).toBe(true);

    // Switch to Ctrl+Shift -> verify preview + persisted preference survive reload
    fireEvent.click(shiftBtn);
    expect(screen.getByTestId('subsession-quick-preview-open').textContent).toContain('Ctrl');
    expect(screen.getByTestId('subsession-quick-preview-open').textContent).toContain('Shift');
    const stored = JSON.parse(localStorage.getItem(`rcc_sync_${KEYBOARD_SHORTCUTS_PREF_KEY}`) ?? '{}');
    expect(stored.v).toEqual({ subSessionQuickModifiers: ['ctrl', 'shift'] });

    cleanup();
    render(<KeyboardShortcutsSection isMacOverride={true} />);
    expect(screen.getByTestId('subsession-mod-ctrl').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('subsession-mod-shift').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('subsession-quick-preview-open').textContent).toContain('⌃');
    expect(screen.getByTestId('subsession-quick-preview-open').textContent).toContain('⇧');

    // Per-section reset restores default Alt only
    fireEvent.click(screen.getByTestId('subsession-mod-reset'));
    expect((screen.getByTestId('subsession-mod-alt') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('subsession-mod-ctrl').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('subsession-mod-shift').getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('subsession-mod-reset')).toBeNull();
    expect((screen.getByTestId('shortcuts-reset-all') as HTMLButtonElement).disabled).toBe(true);
  });

  it('supports interactive recording, clearing, resetting, and conflict reassignment on subSessionCloseAll', () => {
    render(<KeyboardShortcutsSection isMacOverride={false} />);

    const closeAllBtn = screen.getByTestId('shortcut-record-subSessionCloseAll');
    expect(closeAllBtn.textContent).toContain('Ctrl');
    expect(closeAllBtn.textContent).toContain('0');

    // Record custom Alt+Shift+x on subSessionCloseAll
    fireEvent.click(closeAllBtn);
    expect(closeAllBtn.getAttribute('data-shortcut-recording')).toBe('true');
    fireEvent.keyDown(document, { key: 'x', code: 'KeyX', altKey: true, shiftKey: true });
    expect(closeAllBtn.getAttribute('data-shortcut-recording')).toBeNull();
    expect(closeAllBtn.textContent).toContain('Alt');
    expect(closeAllBtn.textContent).toContain('Shift');
    expect(closeAllBtn.textContent).toContain('X');

    // Assigning Alt+i (default serverPrev) to subSessionCloseAll clears serverPrev cleanly
    fireEvent.click(closeAllBtn);
    fireEvent.keyDown(document, { key: 'i', code: 'KeyI', altKey: true });
    expect(closeAllBtn.textContent).toContain('Alt');
    expect(closeAllBtn.textContent).toContain('I');
    expect(screen.getByTestId('shortcut-record-serverPrev').textContent).toContain('Not set');
    expect(screen.getByTestId('shortcuts-status-notice').textContent).toContain('Previous Server');

    // Clear and reset subSessionCloseAll back to Ctrl+0
    fireEvent.click(screen.getByTestId('shortcut-clear-subSessionCloseAll'));
    expect(closeAllBtn.textContent).toContain('Not set');
    fireEvent.click(screen.getByTestId('shortcut-reset-subSessionCloseAll'));
    expect(closeAllBtn.textContent).toContain('Ctrl');
    expect(closeAllBtn.textContent).toContain('0');

    // Interactive recording, persistence, conflict reassignment, clear & reset on toggleTaskMode
    const toggleTaskBtn = screen.getByTestId('shortcut-record-toggleTaskMode');
    expect(toggleTaskBtn.textContent).toContain('Ctrl');
    expect(toggleTaskBtn.textContent).toContain('Shift');
    expect(toggleTaskBtn.textContent).toContain('T');

    fireEvent.click(toggleTaskBtn);
    expect(toggleTaskBtn.getAttribute('data-shortcut-recording')).toBe('true');
    fireEvent.keyDown(document, { key: 't', code: 'KeyT', altKey: true });
    expect(toggleTaskBtn.textContent).toContain('Alt');
    expect(toggleTaskBtn.textContent).toContain('T');
    expect(saveUserPrefMock).toHaveBeenCalledWith(
      KEYBOARD_SHORTCUTS_PREF_KEY,
      expect.stringContaining('"toggleTaskMode":"Alt+t"'),
      expect.anything(),
    );

    // Record custom secondary shortcut Meta+Shift+k
    const toggleTaskSecondaryBtn = screen.getByTestId('shortcut-record-toggleTaskMode-secondary');
    fireEvent.click(toggleTaskSecondaryBtn);
    fireEvent.keyDown(document, { key: 'K', code: 'KeyK', metaKey: true, shiftKey: true });
    expect(toggleTaskSecondaryBtn.textContent).toContain('Win');
    expect(toggleTaskSecondaryBtn.textContent).toContain('Shift');
    expect(toggleTaskSecondaryBtn.textContent).toContain('K');
    expect(saveUserPrefMock).toHaveBeenCalledWith(
      KEYBOARD_SHORTCUTS_PREF_KEY,
      expect.stringContaining('"toggleTaskMode":"Meta+Shift+k"'),
      expect.anything(),
    );

    fireEvent.click(screen.getByTestId('shortcut-clear-toggleTaskMode'));
    expect(toggleTaskBtn.textContent).toContain('Not set');
    fireEvent.click(screen.getByTestId('shortcut-reset-toggleTaskMode'));
    expect(toggleTaskBtn.textContent).toContain('Ctrl');
    expect(toggleTaskBtn.textContent).toContain('Shift');
    expect(toggleTaskBtn.textContent).toContain('T');
    fireEvent.click(screen.getByTestId('shortcut-clear-toggleTaskMode-secondary'));
    expect(toggleTaskSecondaryBtn.textContent).toContain('Not set');

    // Interactive recording, persistence, conflict reassignment, clear & reset on toggleRemoteDesktop
    const toggleRdBtn = screen.getByTestId('shortcut-record-toggleRemoteDesktop');
    expect(toggleRdBtn.textContent).toContain('Ctrl');
    expect(toggleRdBtn.textContent).toContain('Shift');
    expect(toggleRdBtn.textContent).toContain('D');

    fireEvent.click(toggleRdBtn);
    expect(toggleRdBtn.getAttribute('data-shortcut-recording')).toBe('true');
    fireEvent.keyDown(document, { key: 'r', code: 'KeyR', altKey: true });
    expect(toggleRdBtn.textContent).toContain('Alt');
    expect(toggleRdBtn.textContent).toContain('R');
    expect(saveUserPrefMock).toHaveBeenCalledWith(
      KEYBOARD_SHORTCUTS_PREF_KEY,
      expect.stringContaining('"toggleRemoteDesktop":"Alt+r"'),
      expect.anything(),
    );

    // Assigning Alt+r onto tabNext clears toggleRemoteDesktop primary cleanly (conflict reassignment)
    fireEvent.click(screen.getByTestId('shortcut-record-tabNext'));
    fireEvent.keyDown(document, { key: 'r', code: 'KeyR', altKey: true });
    expect(toggleRdBtn.textContent).toContain('Not set');
    fireEvent.click(screen.getByTestId('shortcut-reset-tabNext'));

    fireEvent.click(screen.getByTestId('shortcut-clear-toggleRemoteDesktop'));
    expect(toggleRdBtn.textContent).toContain('Not set');
    fireEvent.click(screen.getByTestId('shortcut-reset-toggleRemoteDesktop'));
    expect(toggleRdBtn.textContent).toContain('Ctrl');
    expect(toggleRdBtn.textContent).toContain('Shift');
    expect(toggleRdBtn.textContent).toContain('D');
  });

  it('configures Mac inline voice double-tap modifier (Shift/Ctrl/Option/Cmd/Disabled) and persists to keyboard_shortcuts_v1', () => {
    render(<KeyboardShortcutsSection isMacOverride />);

    const section = screen.getByTestId('mac-voice-inline-shortcut-section');
    expect(section).not.toBeNull();
    expect(screen.getByTestId('mac-voice-mod-shift').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('mac-voice-mod-ctrl').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('mac-voice-mod-alt').getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('mac-voice-mod-reset')).toBeNull();

    // Switch to Ctrl
    fireEvent.click(screen.getByTestId('mac-voice-mod-ctrl'));
    expect(screen.getByTestId('mac-voice-mod-ctrl').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('mac-voice-mod-reset')).not.toBeNull();
    expect(saveUserPrefMock).toHaveBeenCalledWith(
      KEYBOARD_SHORTCUTS_PREF_KEY,
      expect.stringContaining('"macVoiceInlineModifier":"ctrl"'),
      expect.anything(),
    );

    // Switch to Option (alt)
    fireEvent.click(screen.getByTestId('mac-voice-mod-alt'));
    expect(screen.getByTestId('mac-voice-mod-alt').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('mac-voice-inline-preview').textContent).toContain('⌥');
    expect(saveUserPrefMock).toHaveBeenCalledWith(
      KEYBOARD_SHORTCUTS_PREF_KEY,
      expect.stringContaining('"macVoiceInlineModifier":"alt"'),
      expect.anything(),
    );

    // Switch to Cmd (meta)
    fireEvent.click(screen.getByTestId('mac-voice-mod-meta'));
    expect(screen.getByTestId('mac-voice-mod-meta').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('mac-voice-inline-preview').textContent).toContain('⌘');
    expect(saveUserPrefMock).toHaveBeenCalledWith(
      KEYBOARD_SHORTCUTS_PREF_KEY,
      expect.stringContaining('"macVoiceInlineModifier":"meta"'),
      expect.anything(),
    );

    // Disable double-tap shortcut (null)
    fireEvent.click(screen.getByTestId('mac-voice-mod-off'));
    expect(screen.getByTestId('mac-voice-mod-off').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('mac-voice-inline-preview').textContent).toContain('Disabled');
    expect(saveUserPrefMock).toHaveBeenCalledWith(
      KEYBOARD_SHORTCUTS_PREF_KEY,
      expect.stringContaining('"macVoiceInlineModifier":null'),
      expect.anything(),
    );

    // Reset back to default Shift
    fireEvent.click(screen.getByTestId('mac-voice-mod-reset'));
    expect(screen.getByTestId('mac-voice-mod-shift').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('mac-voice-mod-reset')).toBeNull();
  });

  it('configures task-pair split shortcut (default Ctrl+Shift), supports keyboard modifier recording (Ctrl+Shift keydown/keyup & digit chord), conflict notice, and reset', () => {
    render(<KeyboardShortcutsSection isMacOverride={false} />);

    const splitSection = screen.getByTestId('taskpair-split-shortcuts-section');
    expect(splitSection).not.toBeNull();
    expect(screen.getByTestId('taskpair-split-mod-ctrl').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('taskpair-split-mod-shift').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('taskpair-split-mod-alt').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('taskpair-split-preview').textContent).toContain('Ctrl');
    expect(screen.getByTestId('taskpair-split-preview').textContent).toContain('Shift');
    expect(screen.queryByTestId('taskpair-split-mod-reset')).toBeNull();
    expect(screen.queryByTestId('taskpair-split-conflict')).toBeNull();

    // Start keyboard recording on task-pair split modifiers: record Alt+Shift via keydown + staggered keyup
    const recordBtn = screen.getByTestId('taskpair-split-mod-record');
    fireEvent.click(recordBtn);
    expect(recordBtn.getAttribute('data-shortcut-recording')).toBe('true');
    expect(splitSection.getAttribute('data-shortcut-recording')).toBe('true');

    // Escape alone cancels without altering modifiers
    fireEvent.keyDown(document, { key: 'Escape', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false });
    expect(recordBtn.getAttribute('data-shortcut-recording')).toBeNull();
    expect(screen.getByTestId('taskpair-split-mod-ctrl').getAttribute('aria-pressed')).toBe('true');

    // Now record Alt + Shift, releasing Alt slightly before Shift -> peak Alt+Shift commits cleanly on last keyup
    fireEvent.click(recordBtn);
    fireEvent.keyDown(document, { key: 'Alt', altKey: true });
    fireEvent.keyDown(document, { key: 'Shift', altKey: true, shiftKey: true });
    fireEvent.keyUp(document, { key: 'Alt', altKey: false, shiftKey: true });
    // Still recording while Shift remains held
    expect(recordBtn.getAttribute('data-shortcut-recording')).toBe('true');
    fireEvent.keyUp(document, { key: 'Shift', altKey: false, shiftKey: false });
    expect(recordBtn.getAttribute('data-shortcut-recording')).toBeNull();
    expect(screen.getByTestId('taskpair-split-mod-alt').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('taskpair-split-mod-shift').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('taskpair-split-mod-ctrl').getAttribute('aria-pressed')).toBe('false');
    expect(saveUserPrefMock).toHaveBeenCalledWith(
      KEYBOARD_SHORTCUTS_PREF_KEY,
      expect.stringContaining('"taskPairSplitModifiers":["alt","shift"]'),
      expect.anything(),
    );

    // Setting task-pair split to ['ctrl'] collides with main-tab quick modifiers -> conflict warning on both sections
    fireEvent.click(screen.getByTestId('taskpair-split-mod-record'));
    fireEvent.keyDown(document, { key: 'Control', ctrlKey: true });
    fireEvent.keyUp(document, { key: 'Control', ctrlKey: false });
    expect(screen.getByTestId('taskpair-split-conflict').textContent).toContain('Main Tab Quick Switch Shortcuts');
    expect(screen.getByTestId('maintab-quick-conflict').textContent).toContain('Task Pair Split View Shortcuts');

    // Setting task-pair split to ['alt'] collides with sub-session quick modifiers -> conflict warning on both sections
    fireEvent.click(screen.getByTestId('taskpair-split-mod-record'));
    fireEvent.keyDown(document, { key: 'Alt', altKey: true });
    fireEvent.keyUp(document, { key: 'Alt', altKey: false });
    expect(screen.getByTestId('taskpair-split-conflict').textContent).toContain('Sub-session Quick Shortcuts');
    expect(screen.getByTestId('subsession-quick-conflict').textContent).toContain('Task Pair Split View Shortcuts');

    // Record Ctrl+Shift+Digit1 chord -> commits ['ctrl', 'shift'] immediately & restores default (reset button disappears, conflict clears)
    fireEvent.click(screen.getByTestId('taskpair-split-mod-record'));
    fireEvent.keyDown(document, { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId('taskpair-split-mod-ctrl').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('taskpair-split-mod-shift').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('taskpair-split-conflict')).toBeNull();
    expect(screen.queryByTestId('taskpair-split-mod-reset')).toBeNull();

    // Sub-session quick modifier recorder also supports keyboard recording Ctrl+Shift
    fireEvent.click(screen.getByTestId('subsession-mod-record'));
    fireEvent.keyDown(document, { key: 'Control', ctrlKey: true });
    fireEvent.keyDown(document, { key: 'Shift', ctrlKey: true, shiftKey: true });
    fireEvent.keyUp(document, { key: 'Control', ctrlKey: false, shiftKey: true });
    fireEvent.keyUp(document, { key: 'Shift', ctrlKey: false, shiftKey: false });
    expect(screen.getByTestId('subsession-mod-ctrl').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('subsession-mod-shift').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('subsession-quick-conflict')).toBeTruthy();

    // Reset sub-session modifiers clears conflict
    fireEvent.click(screen.getByTestId('subsession-mod-reset'));
    expect(screen.queryByTestId('subsession-quick-conflict')).toBeNull();
  });

  it('renders main-tab quick switch modifier controls, records custom modifiers, detects conflicts, and resets', () => {
    render(<KeyboardShortcutsSection isMacOverride={true} />);

    const mainTabSection = screen.getByTestId('maintab-quick-shortcuts-section');
    expect(mainTabSection).toBeTruthy();
    expect(screen.getByTestId('maintab-mod-ctrl').getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByTestId('maintab-mod-ctrl') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('maintab-quick-preview').textContent).toContain('⌃');
    expect(screen.getByTestId('maintab-quick-preview').textContent).toContain('1–9');
    expect(screen.queryByTestId('maintab-mod-reset')).toBeNull();

    // Record Ctrl+Alt via recorder button + Digit1 chord
    fireEvent.click(screen.getByTestId('maintab-mod-record'));
    expect(mainTabSection.getAttribute('data-shortcut-recording')).toBe('true');
    fireEvent.keyDown(document, { key: '1', code: 'Digit1', ctrlKey: true, altKey: true });
    expect(mainTabSection.getAttribute('data-shortcut-recording')).toBeNull();
    expect(screen.getByTestId('maintab-mod-ctrl').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('maintab-mod-alt').getAttribute('aria-pressed')).toBe('true');
    expect(saveUserPrefMock).toHaveBeenCalledWith(
      KEYBOARD_SHORTCUTS_PREF_KEY,
      expect.stringContaining('"mainTabQuickModifiers":["ctrl","alt"]'),
      expect.anything(),
    );

    // Colliding with sub-session quick modifiers (Alt) surfaces conflict warning on both sections
    fireEvent.click(screen.getByTestId('maintab-mod-record'));
    fireEvent.keyDown(document, { key: 'Alt', altKey: true });
    fireEvent.keyUp(document, { key: 'Alt', altKey: false });
    expect(screen.getByTestId('maintab-quick-conflict').textContent).toContain('Sub-session Quick Shortcuts');
    expect(screen.getByTestId('subsession-quick-conflict').textContent).toContain('Main Tab Quick Switch Shortcuts');

    // Reset restores ['ctrl'] and clears conflict
    fireEvent.click(screen.getByTestId('maintab-mod-reset'));
    expect(screen.getByTestId('maintab-mod-ctrl').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('maintab-quick-conflict')).toBeNull();
    expect(screen.queryByTestId('maintab-mod-reset')).toBeNull();

    // Cross-conflict: recording Ctrl+1 in a regular slot (tabNext) must warn on BOTH tabNext and mainTab group,
    // and recording Alt+1 (Option+1) in tabNext must warn on BOTH tabNext and subSession group;
    // changing to Ctrl+0 or changing modifiers to Ctrl+Alt clears warnings cleanly.
    fireEvent.click(screen.getByTestId('shortcut-record-tabNext'));
    fireEvent.keyDown(document, { key: '1', code: 'Digit1', ctrlKey: true });
    expect(screen.getByTestId('shortcut-conflict-tabNext').textContent).toContain('Main Tab Quick Switch Shortcuts');
    expect(screen.getByTestId('maintab-quick-conflict').textContent).toContain('Next Tab');

    fireEvent.click(screen.getByTestId('shortcut-record-tabNext'));
    fireEvent.keyDown(document, { key: '¡', code: 'Digit1', altKey: true });
    expect(screen.getByTestId('shortcut-conflict-tabNext').textContent).toContain('Sub-session Quick Shortcuts');
    expect(screen.getByTestId('subsession-quick-conflict').textContent).toContain('Next Tab');
    expect(screen.queryByTestId('maintab-quick-conflict')).toBeNull();

    fireEvent.click(screen.getByTestId('shortcut-record-tabNext'));
    fireEvent.keyDown(document, { key: '0', code: 'Digit0', ctrlKey: true });
    expect(screen.queryByTestId('shortcut-conflict-tabNext')).toBeNull();
    expect(screen.queryByTestId('subsession-quick-conflict')).toBeNull();
    expect(screen.queryByTestId('maintab-quick-conflict')).toBeNull();

    fireEvent.click(screen.getByTestId('shortcut-record-tabNext'));
    fireEvent.keyDown(document, { key: '1', code: 'Digit1', ctrlKey: true });
    expect(screen.getByTestId('shortcut-conflict-tabNext').textContent).toContain('Main Tab Quick Switch Shortcuts');
    expect(screen.getByTestId('maintab-quick-conflict').textContent).toContain('Next Tab');

      fireEvent.click(screen.getByTestId('maintab-mod-record'));
      fireEvent.keyDown(document, { key: '1', code: 'Digit1', ctrlKey: true, altKey: true });
      expect(screen.queryByTestId('shortcut-conflict-tabNext')).toBeNull();
      expect(screen.queryByTestId('maintab-quick-conflict')).toBeNull();
    });

    it('renders Cmd/Win defaults, records/toggles modifiers, detects conflicts, and resets server quick switch shortcuts', () => {
      // Non-Mac defaults to Win 1–9
      const nonMacView = render(<KeyboardShortcutsSection isMacOverride={false} />);
      expect(screen.getByTestId('server-quick-shortcuts-section')).toBeTruthy();
      expect(screen.getByTestId('server-quick-mod-meta').getAttribute('aria-pressed')).toBe('true');
      expect((screen.getByTestId('server-quick-mod-meta') as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByTestId('server-quick-preview').textContent).toContain('Win');
      expect(screen.getByTestId('server-quick-preview').textContent).toContain('1–9');
      expect(screen.queryByTestId('server-quick-mod-reset')).toBeNull();
      nonMacView.unmount();

      // macOS defaults to ⌘ 1–9
      render(<KeyboardShortcutsSection isMacOverride={true} />);
      const serverSection = screen.getByTestId('server-quick-shortcuts-section');
      expect(screen.getByTestId('server-quick-preview').textContent).toContain('⌘');
      expect(screen.getByTestId('server-quick-preview').textContent).toContain('1–9');

      // Record Ctrl+Alt via recorder
      fireEvent.click(screen.getByTestId('server-quick-mod-record'));
      expect(serverSection.getAttribute('data-shortcut-recording')).toBe('true');
      fireEvent.keyDown(document, { key: '2', code: 'Digit2', ctrlKey: true, altKey: true });
      expect(serverSection.getAttribute('data-shortcut-recording')).toBeNull();
      expect(screen.getByTestId('server-quick-mod-ctrl').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('server-quick-mod-alt').getAttribute('aria-pressed')).toBe('true');
      expect(saveUserPrefMock).toHaveBeenCalledWith(
        KEYBOARD_SHORTCUTS_PREF_KEY,
        expect.stringContaining('"serverQuickModifiers":["ctrl","alt"]'),
        expect.anything(),
      );

      // Colliding with mainTab (Ctrl) shows conflict warning on both sections
      fireEvent.click(screen.getByTestId('server-quick-mod-alt'));
      expect(screen.getByTestId('server-quick-conflict').textContent).toContain('Main Tab Quick Switch Shortcuts');
      expect(screen.getByTestId('maintab-quick-conflict').textContent).toContain('Server Quick Switch Shortcuts');

      // Reset restores ['meta'] and clears conflicts
      fireEvent.click(screen.getByTestId('server-quick-mod-reset'));
      expect(screen.getByTestId('server-quick-mod-meta').getAttribute('aria-pressed')).toBe('true');
      expect(screen.queryByTestId('server-quick-conflict')).toBeNull();
      expect(screen.queryByTestId('server-quick-mod-reset')).toBeNull();

      // Cross-conflict with single-slot Meta+1
      fireEvent.click(screen.getByTestId('shortcut-record-serverNext'));
      fireEvent.keyDown(document, { key: '1', code: 'Digit1', metaKey: true });
      expect(screen.getByTestId('shortcut-conflict-serverNext').textContent).toContain('Server Quick Switch Shortcuts');
      expect(screen.getByTestId('server-quick-conflict').textContent).toContain('Next Server');
    });

  it('arms PC App suppression before entering active recording, releases on exit/unmount, and handles late/cancelled deferred acks safely', async () => {
    let resolveDeferred!: (value: boolean) => void;
    const setRecording = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveDeferred = resolve;
    }));
    const runtime = window as unknown as { __IMCODES_PC_APP__?: unknown };
    const previousBridge = runtime.__IMCODES_PC_APP__;
    runtime.__IMCODES_PC_APP__ = {
      isElectron: true,
      shortcuts: { setRecording },
    };
    try {
      const view = render(<KeyboardShortcutsSection isMacOverride={false} />);
      setRecording.mockClear();

      // 1. Click single-slot recorder with deferred setRecording(true): UI stays unannounced (no data-shortcut-recording="true") until ack resolves true
      const slotBtn = screen.getByTestId('shortcut-record-tabNext');
      fireEvent.click(slotBtn);
      expect(setRecording).toHaveBeenCalledWith(true);
      expect(slotBtn.getAttribute('data-shortcut-arming')).toBe('true');
      expect(slotBtn.getAttribute('data-shortcut-recording')).toBeNull();
      expect(screen.queryByText('Press shortcut…')).toBeNull();

      // Resolving ack transitions to active recording; recorded chord executes & restores setRecording(false)
      await act(async () => {
        resolveDeferred(true);
      });
      await waitFor(() => expect(slotBtn.getAttribute('data-shortcut-recording')).toBe('true'));
      expect(slotBtn.getAttribute('data-shortcut-arming')).toBeNull();

      fireEvent.keyDown(document, { key: 'r', code: 'KeyR', ctrlKey: true });
      await waitFor(() => expect(slotBtn.getAttribute('data-shortcut-recording')).toBeNull());
      expect(setRecording).toHaveBeenLastCalledWith(false);
      expect(slotBtn.textContent).toContain('Ctrl');
      expect(slotBtn.textContent).toContain('R');

      // 2. Cancel during deferred arming -> late true ack never activates recorder UI and rolls back setRecording(false)
      setRecording.mockClear();
      let resolveCancelledAck!: (value: boolean) => void;
      setRecording.mockImplementationOnce(() => new Promise<boolean>((resolve) => {
        resolveCancelledAck = resolve;
      }));
      fireEvent.click(screen.getByTestId('subsession-mod-record'));
      expect(setRecording).toHaveBeenCalledWith(true);
      expect(screen.getByTestId('subsession-mod-record').getAttribute('data-shortcut-recording')).toBeNull();

      fireEvent.click(screen.getByTestId('subsession-mod-cancel'));
      expect(setRecording).toHaveBeenLastCalledWith(false);

      await act(async () => {
        resolveCancelledAck(true);
      });
      expect(screen.getByTestId('subsession-mod-record').getAttribute('data-shortcut-recording')).toBeNull();
      expect(setRecording).toHaveBeenLastCalledWith(false);

      // 3. Unmount while modifier recorder is active -> restores setRecording(false)
      let resolveModAck!: (value: boolean) => void;
      setRecording.mockImplementationOnce(() => new Promise<boolean>((resolve) => {
        resolveModAck = resolve;
      }));
      fireEvent.click(screen.getByTestId('subsession-mod-record'));
      await act(async () => {
        resolveModAck(true);
      });
      await waitFor(() => expect(screen.getByTestId('subsession-mod-record').getAttribute('data-shortcut-recording')).toBe('true'));
      view.unmount();
      expect(setRecording).toHaveBeenLastCalledWith(false);
    } finally {
      runtime.__IMCODES_PC_APP__ = previousBridge;
    }
  });
});
