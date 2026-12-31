/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import {
  acquireRemoteDesktopCapture,
  resetRemoteDesktopCaptureForTests,
} from '../src/remote-desktop-capture-coordinator.js';
import {
  DEFAULT_MAC_VOICE_INLINE_MODIFIER,
  DEFAULT_MAIN_TAB_QUICK_MODIFIERS,
  DEFAULT_SERVER_QUICK_MODIFIERS,
  DEFAULT_SUBSESSION_QUICK_MODIFIERS,
  DEFAULT_TASK_PAIR_SPLIT_MODIFIERS,
  applyMacVoiceInlineModifier,
  applyMainTabQuickModifiers,
  applyServerQuickModifiers,
  applyShortcutSlotOverride,
  applySubSessionQuickModifiers,
  applyTaskPairSplitModifiers,
  areMainTabQuickModifiersEqual,
  areServerQuickModifiersEqual,
  areSubSessionQuickModifiersEqual,
  canHandleGlobalNavigationShortcut,
  canHandleOpenSettingsShortcut,
  canHandleReturnToMainWindowShortcut,
  canHandleSidebarToggleShortcut,
  canHandleStandaloneRemoteDesktopTabShortcut,
  canHandleToggleRemoteDesktopShortcut,
  canHandleToggleTaskModeShortcut,
  chordFromKeyboardEvent,
  cycleOrderedId,
  findShortcutConflicts,
  findShortcutSlotConflicts,
  focusComposerElement,
  formatShortcutKeycaps,
  formatShortcutModifierKeycaps,
  formatSubSessionQuickModifierKeycaps,
  getDefaultMainTabQuickModifiers,
  getDefaultSecondaryShortcuts,
  getDefaultServerQuickModifiers,
  getDefaultShortcuts,
  getDefaultSubSessionQuickModifiers,
  getDefaultTaskPairSplitModifiers,
  isMacPlatform,
  matchMainTabQuickShortcut,
  matchServerQuickShortcut,
  matchesDesktopTerminalPasteShortcut,
  matchesOpenSettingsShortcut,
  matchesReservedAppShortcutForTerminal,
  matchesShortcutChord,
  matchesSidebarToggleShortcut,
  matchNavigationShortcutAction,
  matchNavigationShortcutBinding,
  matchSubSessionQuickShortcut,
  matchTaskPairSplitQuickShortcut,
  normalizeShortcutChordString,
  parseModifierDigitChord,
  resolveFocusedFallbackSessionName,
  setActiveAppShortcutConfig,
  parseShortcutChord,
  resolveFocusedKeyboardViewMode,
  resolveKeyboardShortcuts,
  resolveKeyboardShortcutSlots,
  resolveMacVoiceInlineModifier,
  resolveMainTabQuickModifiers,
  resolveServerQuickModifiers,
  resolveSubSessionQuickModifiers,
  resolveTaskPairSplitModifiers,
  sanitizeMacVoiceInlineModifier,
  sanitizeShortcutOverrides,
  sanitizeSubSessionQuickModifiers,
  serializeShortcutChord,
  sortSessionsByTabOrder,
} from '../src/keyboard-shortcuts.js';
import {
  canReassertNavigationComposerFocus,
  isNeutralActiveElement,
  isProtectedFocusTarget,
} from '../src/util/composer-focus.js';

describe('keyboard-shortcuts core helpers', () => {
  it('detects macOS vs Windows/Linux platforms and provides matching defaults', () => {
    expect(isMacPlatform({ platform: 'MacIntel', userAgent: 'Mozilla/5.0' })).toBe(true);
    expect(isMacPlatform({ userAgentData: { platform: 'macOS' }, platform: '', userAgent: '' })).toBe(true);
    expect(isMacPlatform({ platform: 'Win32', userAgent: 'Windows NT 10.0' })).toBe(false);
    expect(isMacPlatform({ platform: 'Linux x86_64', userAgent: 'X11; Linux x86_64' })).toBe(false);

    expect(getDefaultShortcuts(true)).toEqual({
      serverPrev: 'Alt+i',
      serverNext: 'Alt+k',
      tabPrev: 'Alt+j',
      tabNext: 'Alt+l',
      subSessionCloseAll: 'Ctrl+0',
      toggleTaskMode: 'Ctrl+Shift+t',
      toggleRemoteDesktop: 'Ctrl+Shift+d',
    });

    expect(getDefaultShortcuts(false)).toEqual({
      serverPrev: 'Alt+i',
      serverNext: 'Alt+k',
      tabPrev: 'Alt+j',
      tabNext: 'Alt+l',
      subSessionCloseAll: 'Ctrl+0',
      toggleTaskMode: 'Ctrl+Shift+t',
      toggleRemoteDesktop: 'Ctrl+Shift+d',
    });

    expect(getDefaultSecondaryShortcuts(true)).toEqual({
      serverPrev: 'Ctrl+w',
      serverNext: 'Ctrl+s',
      tabPrev: 'Ctrl+a',
      tabNext: 'Ctrl+d',
      subSessionCloseAll: null,
      toggleTaskMode: null,
      toggleRemoteDesktop: null,
    });

    expect(getDefaultSecondaryShortcuts(false)).toEqual({
      serverPrev: null,
      serverNext: null,
      tabPrev: null,
      tabNext: null,
      subSessionCloseAll: null,
      toggleTaskMode: null,
      toggleRemoteDesktop: null,
    });
  });

  it('parses, serializes, normalizes, and formats keycaps accurately', () => {
    expect(parseShortcutChord('cmd+shift+left')).toEqual({
      meta: true,
      ctrl: false,
      alt: false,
      shift: true,
      key: 'ArrowLeft',
    });
    expect(serializeShortcutChord({
      meta: true,
      ctrl: false,
      alt: true,
      shift: false,
      key: 'ArrowUp',
    })).toBe('Meta+Alt+ArrowUp');
    expect(normalizeShortcutChordString('control+alt+K')).toBe('Ctrl+Alt+k');
    expect(normalizeShortcutChordString('ctrl+shift++')).toBe('Ctrl+Shift+Plus');
    expect(normalizeShortcutChordString('Ctrl+Shift+Plus')).toBe('Ctrl+Shift+Plus');
    expect(normalizeShortcutChordString('Shift+ArrowDown')).toBe('Shift+ArrowDown');
    expect(normalizeShortcutChordString('ArrowUp')).toBe('ArrowUp');
    expect(normalizeShortcutChordString('Shift+a')).toBeNull();
    expect(normalizeShortcutChordString('Ctrl+')).toBeNull();
    expect(normalizeShortcutChordString('Ctrl+++')).toBeNull();
    expect(normalizeShortcutChordString('Escape')).toBeNull();
    expect(normalizeShortcutChordString('')).toBeNull();

    expect(formatShortcutKeycaps('Ctrl+w', true)).toEqual(['⌃', 'W']);
    expect(formatShortcutKeycaps('Ctrl+s', true)).toEqual(['⌃', 'S']);
    expect(formatShortcutKeycaps('Ctrl+a', true)).toEqual(['⌃', 'A']);
    expect(formatShortcutKeycaps('Ctrl+d', true)).toEqual(['⌃', 'D']);
    expect(formatShortcutKeycaps('Ctrl+w', false)).toEqual(['Ctrl', 'W']);
    expect(formatShortcutKeycaps('Ctrl+s', false)).toEqual(['Ctrl', 'S']);
    expect(formatShortcutKeycaps('Ctrl+a', false)).toEqual(['Ctrl', 'A']);
    expect(formatShortcutKeycaps('Ctrl+d', false)).toEqual(['Ctrl', 'D']);
    expect(formatShortcutKeycaps('Alt+i', false)).toEqual(['Alt', 'I']);
    expect(formatShortcutKeycaps('Alt+k', false)).toEqual(['Alt', 'K']);
    expect(formatShortcutKeycaps('Alt+j', false)).toEqual(['Alt', 'J']);
    expect(formatShortcutKeycaps('Alt+l', false)).toEqual(['Alt', 'L']);
    expect(formatShortcutKeycaps('Alt+i', true)).toEqual(['⌥', 'I']);
    expect(formatShortcutKeycaps('Meta+ArrowUp', true)).toEqual(['⌘', '↑']);
    expect(formatShortcutKeycaps('Meta+Shift+ArrowLeft', true)).toEqual(['⇧', '⌘', '←']);
    expect(formatShortcutKeycaps('Meta+Shift+ArrowRight', true)).toEqual(['⇧', '⌘', '→']);
    expect(formatShortcutKeycaps('Ctrl+ArrowLeft', false)).toEqual(['Ctrl', '←']);
    expect(formatShortcutKeycaps('Ctrl+Alt+Shift+k', false)).toEqual(['Ctrl', 'Alt', 'Shift', 'K']);
    expect(formatShortcutKeycaps('Ctrl+Shift+Plus', false)).toEqual(['Ctrl', 'Shift', '+']);
    expect(formatShortcutKeycaps('Meta+Shift+Plus', true)).toEqual(['⇧', '⌘', '+']);
    expect(formatShortcutKeycaps('Shift+Home', false)).toEqual(['Shift', 'Home']);
  });

  it('merges user overrides and preserves null cleared bindings across platform defaults', () => {
    const clean = sanitizeShortcutOverrides({
      serverPrev: 'Alt+ArrowUp',
      serverNext: null,
      tabPrev: 'invalid+escape',
      tabNext: 'Shift+a',
      unknownAction: 'Ctrl+k',
    } as unknown);
    expect(clean).toEqual({
      serverPrev: 'Alt+ArrowUp',
      serverNext: null,
    });

    expect(resolveKeyboardShortcuts(clean, true)).toEqual({
      serverPrev: 'Alt+ArrowUp',
      serverNext: null,
      tabPrev: 'Alt+j',
      tabNext: 'Alt+l',
      subSessionCloseAll: 'Ctrl+0',
      toggleTaskMode: 'Ctrl+Shift+t',
      toggleRemoteDesktop: 'Ctrl+Shift+d',
    });
    expect(resolveKeyboardShortcuts({ tabPrev: 'Meta+ArrowLeft', tabNext: 'Meta+ArrowRight' }, true)).toEqual({
      serverPrev: 'Alt+i',
      serverNext: 'Alt+k',
      tabPrev: 'Meta+ArrowLeft',
      tabNext: 'Meta+ArrowRight',
      subSessionCloseAll: 'Ctrl+0',
      toggleTaskMode: 'Ctrl+Shift+t',
      toggleRemoteDesktop: 'Ctrl+Shift+d',
    });
    expect(resolveKeyboardShortcuts(clean, false)).toEqual({
      serverPrev: 'Alt+ArrowUp',
      serverNext: null,
      tabPrev: 'Alt+j',
      tabNext: 'Alt+l',
      subSessionCloseAll: 'Ctrl+0',
      toggleTaskMode: 'Ctrl+Shift+t',
      toggleRemoteDesktop: 'Ctrl+Shift+d',
    });

    // Dual-slot sanitization, legacy backward compatibility, and non-resurrecting clear semantics
    expect(resolveKeyboardShortcutSlots({ tabPrev: 'Meta+ArrowLeft' }, true)).toEqual({
      serverPrev: { primary: 'Alt+i', secondary: 'Ctrl+w' },
      serverNext: { primary: 'Alt+k', secondary: 'Ctrl+s' },
      tabPrev: { primary: 'Meta+ArrowLeft', secondary: 'Ctrl+a' },
      tabNext: { primary: 'Alt+l', secondary: 'Ctrl+d' },
      subSessionCloseAll: { primary: 'Ctrl+0', secondary: null },
      toggleTaskMode: { primary: 'Ctrl+Shift+t', secondary: null },
      toggleRemoteDesktop: { primary: 'Ctrl+Shift+d', secondary: null },
    });

    const dirtyDual = sanitizeShortcutOverrides({
      tabPrev: 'Meta+ArrowLeft',
      secondary: {
        tabPrev: null,
        tabNext: 'control+arrowright',
        serverPrev: 'Shift+a',
        unknownAction: 'Ctrl+k',
      },
    } as unknown);
    expect(dirtyDual).toEqual({
      tabPrev: 'Meta+ArrowLeft',
      secondary: {
        tabPrev: null,
        tabNext: 'Ctrl+ArrowRight',
      },
    });
    expect(resolveKeyboardShortcutSlots(dirtyDual, true)).toEqual({
      serverPrev: { primary: 'Alt+i', secondary: 'Ctrl+w' },
      serverNext: { primary: 'Alt+k', secondary: 'Ctrl+s' },
      tabPrev: { primary: 'Meta+ArrowLeft', secondary: null },
      tabNext: { primary: 'Alt+l', secondary: 'Ctrl+ArrowRight' },
      subSessionCloseAll: { primary: 'Ctrl+0', secondary: null },
      toggleTaskMode: { primary: 'Ctrl+Shift+t', secondary: null },
      toggleRemoteDesktop: { primary: 'Ctrl+Shift+d', secondary: null },
    });
    expect(resolveKeyboardShortcutSlots({}, false)).toEqual({
      serverPrev: { primary: 'Alt+i', secondary: null },
      serverNext: { primary: 'Alt+k', secondary: null },
      tabPrev: { primary: 'Alt+j', secondary: null },
      tabNext: { primary: 'Alt+l', secondary: null },
      subSessionCloseAll: { primary: 'Ctrl+0', secondary: null },
      toggleTaskMode: { primary: 'Ctrl+Shift+t', secondary: null },
      toggleRemoteDesktop: { primary: 'Ctrl+Shift+d', secondary: null },
    });

    // applyShortcutSlotOverride persists explicit null for cleared non-null defaults and prunes redundant defaults
    const clearedMacSecondary = applyShortcutSlotOverride({}, 'tabPrev', 'secondary', null, true);
    expect(clearedMacSecondary).toEqual({ secondary: { tabPrev: null } });
    expect(resolveKeyboardShortcutSlots(clearedMacSecondary, true).tabPrev).toEqual({
      primary: 'Alt+j',
      secondary: null,
    });
    const restoredMacSecondary = applyShortcutSlotOverride(clearedMacSecondary, 'tabPrev', 'secondary', 'Ctrl+a', true);
    expect(restoredMacSecondary).toEqual({});

    const customWinSecondary = applyShortcutSlotOverride({}, 'tabPrev', 'secondary', 'Ctrl+ArrowLeft', false);
    expect(customWinSecondary).toEqual({ secondary: { tabPrev: 'Ctrl+ArrowLeft' } });
    expect(applyShortcutSlotOverride(customWinSecondary, 'tabPrev', 'secondary', null, false)).toEqual({});
  });

  it('captures valid chords (modifiers or non-typing nav/function keys) and rejects bare typing, Shift+letter, modifiers, Escape, and IME', () => {
    expect(chordFromKeyboardEvent({ key: 'Meta', code: 'MetaLeft', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBeNull();
    expect(chordFromKeyboardEvent({ key: 'Control', code: 'ControlLeft', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false })).toBeNull();
    expect(chordFromKeyboardEvent({ key: 'Escape', code: 'Escape', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBeNull();
    expect(chordFromKeyboardEvent({ key: 'Escape', code: 'Escape', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false })).toBeNull();
    expect(chordFromKeyboardEvent({ key: 'a', code: 'KeyA', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBeNull();
    expect(chordFromKeyboardEvent({ key: 'A', code: 'KeyA', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true })).toBeNull();
    expect(chordFromKeyboardEvent({ key: '+', code: 'Equal', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true })).toBeNull();
    expect(chordFromKeyboardEvent({ key: ' ', code: 'Space', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBeNull();
    expect(chordFromKeyboardEvent({ key: 'Enter', code: 'Enter', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBeNull();
    expect(chordFromKeyboardEvent({ key: 'Tab', code: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true })).toBeNull();
    expect(chordFromKeyboardEvent({ key: 'k', code: 'KeyK', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, isComposing: true })).toBeNull();

    // Non-typing navigation & function keys (with or without Shift) are allowed
    expect(chordFromKeyboardEvent({ key: 'ArrowUp', code: 'ArrowUp', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe('ArrowUp');
    expect(chordFromKeyboardEvent({ key: 'Home', code: 'Home', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe('Home');
    expect(chordFromKeyboardEvent({ key: 'PageDown', code: 'PageDown', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true })).toBe('Shift+PageDown');
    expect(chordFromKeyboardEvent({ key: 'F6', code: 'F6', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe('F6');

    expect(chordFromKeyboardEvent({ key: 'ArrowUp', code: 'ArrowUp', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe('Meta+ArrowUp');
    expect(chordFromKeyboardEvent({ key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true })).toBe('Meta+Shift+ArrowLeft');
    expect(chordFromKeyboardEvent({ key: 'ArrowRight', code: 'ArrowRight', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true })).toBe('Meta+Shift+ArrowRight');
    expect(chordFromKeyboardEvent({ key: 'ArrowRight', code: 'ArrowRight', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true })).toBe('Ctrl+Shift+ArrowRight');
    expect(chordFromKeyboardEvent({ key: '˚', code: 'KeyK', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false })).toBe('Alt+k');
    // Dead-key Option/Alt+letter (e.g. macOS Option+i -> Dead with code KeyI) still recovers physical letter
    expect(chordFromKeyboardEvent({ key: 'Dead', code: 'KeyI', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false })).toBe('Alt+i');
    // Bare dead key without Alt stays ignored
    expect(chordFromKeyboardEvent({ key: 'Dead', code: 'BracketLeft', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBeNull();
    // Uppercase/IME glyph under Alt+key on non-Mac still normalizes cleanly via physical code
    expect(chordFromKeyboardEvent({ key: 'I', code: 'KeyI', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false })).toBe('Alt+i');
    expect(chordFromKeyboardEvent({ key: 'ш', code: 'KeyI', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false })).toBe('Alt+i');

    // Plus separator key round-trips cleanly across capture -> sanitize -> JSON storage -> match
    const plusEvt = { key: '+', code: 'Equal', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true };
    const capturedPlus = chordFromKeyboardEvent(plusEvt);
    expect(capturedPlus).toBe('Ctrl+Shift+Plus');
    const persisted = JSON.parse(JSON.stringify(sanitizeShortcutOverrides({ tabNext: capturedPlus })));
    expect(persisted.tabNext).toBe('Ctrl+Shift+Plus');
    expect(matchesShortcutChord(plusEvt, persisted.tabNext)).toBe(true);
    expect(matchesShortcutChord({ key: '=', code: 'Equal', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, persisted.tabNext)).toBe(false);

    const metaPlusEvt = { key: '+', code: 'NumpadAdd', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    const capturedMetaPlus = chordFromKeyboardEvent(metaPlusEvt);
    expect(capturedMetaPlus).toBe('Meta+Plus');
    expect(sanitizeShortcutOverrides({ tabPrev: capturedMetaPlus }).tabPrev).toBe('Meta+Plus');
    expect(matchesShortcutChord(metaPlusEvt, 'Meta+Plus')).toBe(true);
  });

  it('matches exact modifier combinations and detects conflicts', () => {
    const macShortcuts = getDefaultShortcuts(true);
    const nonMacShortcuts = getDefaultShortcuts(false);
    expect(macShortcuts).toEqual(nonMacShortcuts);
    // macOS unified defaults match Alt+i/k/j/l (including Option dead-key/glyph events) and do NOT intercept Ctrl+w/s/a/d
    expect(matchNavigationShortcutAction(
      { key: 'Dead', code: 'KeyI', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      macShortcuts,
    )).toBe('serverPrev');
    expect(matchNavigationShortcutAction(
      { key: '˚', code: 'KeyK', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      macShortcuts,
    )).toBe('serverNext');
    expect(matchNavigationShortcutAction(
      { key: '∆', code: 'KeyJ', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      macShortcuts,
    )).toBe('tabPrev');
    expect(matchNavigationShortcutAction(
      { key: '¬', code: 'KeyL', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      macShortcuts,
    )).toBe('tabNext');
    expect(matchNavigationShortcutAction(
      { key: 'w', code: 'KeyW', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      macShortcuts,
    )).toBeNull();
    expect(matchNavigationShortcutAction(
      { key: 's', code: 'KeyS', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      macShortcuts,
    )).toBeNull();
    expect(matchNavigationShortcutAction(
      { key: 'a', code: 'KeyA', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      macShortcuts,
    )).toBeNull();
    expect(matchNavigationShortcutAction(
      { key: 'd', code: 'KeyD', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      macShortcuts,
    )).toBeNull();

    // Non-macOS (Windows/Linux) defaults match Alt+i/k/j/l and do NOT intercept Ctrl+w/s/a/d
    expect(matchNavigationShortcutAction(
      { key: 'i', code: 'KeyI', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      nonMacShortcuts,
    )).toBe('serverPrev');
    expect(matchNavigationShortcutAction(
      { key: 'k', code: 'KeyK', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      nonMacShortcuts,
    )).toBe('serverNext');
    expect(matchNavigationShortcutAction(
      { key: 'j', code: 'KeyJ', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      nonMacShortcuts,
    )).toBe('tabPrev');
    expect(matchNavigationShortcutAction(
      { key: 'l', code: 'KeyL', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      nonMacShortcuts,
    )).toBe('tabNext');
    expect(matchNavigationShortcutAction(
      { key: 'w', code: 'KeyW', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      nonMacShortcuts,
    )).toBeNull();
    expect(matchNavigationShortcutAction(
      { key: 's', code: 'KeyS', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      nonMacShortcuts,
    )).toBeNull();
    expect(matchNavigationShortcutAction(
      { key: 'a', code: 'KeyA', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      nonMacShortcuts,
    )).toBeNull();
    expect(matchNavigationShortcutAction(
      { key: 'd', code: 'KeyD', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      nonMacShortcuts,
    )).toBeNull();

    // Explicit user overrides to Ctrl+w/Ctrl+a still match when configured on macOS or non-Mac
    const macWithCtrlA = resolveKeyboardShortcuts({ tabPrev: 'Ctrl+a' }, true);
    expect(matchNavigationShortcutAction(
      { key: 'a', code: 'KeyA', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      macWithCtrlA,
    )).toBe('tabPrev');
    const nonMacWithCtrlW = resolveKeyboardShortcuts({ serverPrev: 'Ctrl+w' }, false);
    expect(matchNavigationShortcutAction(
      { key: 'w', code: 'KeyW', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      nonMacWithCtrlW,
    )).toBe('serverPrev');

    expect(matchNavigationShortcutAction(
      { key: 'ArrowUp', code: 'ArrowUp', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
      macShortcuts,
    )).toBeNull();
    expect(matchNavigationShortcutAction(
      { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
      macShortcuts,
    )).toBeNull();
    expect(matchNavigationShortcutAction(
      { key: 'w', code: 'KeyW', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
      macShortcuts,
    )).toBeNull();
    expect(matchNavigationShortcutAction(
      { key: 'i', code: 'KeyI', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
      nonMacShortcuts,
    )).toBeNull();
    expect(matchesShortcutChord(
      { key: 'a', code: 'KeyA', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      'Ctrl+a',
    )).toBe(true);
    expect(matchesShortcutChord(
      { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      'Ctrl+ArrowLeft',
    )).toBe(true);

    expect(findShortcutConflicts({
      serverPrev: 'Ctrl+ArrowUp',
      serverNext: 'Ctrl+ArrowDown',
      tabPrev: 'Ctrl+ArrowUp',
      tabNext: null,
      subSessionCloseAll: 'Ctrl+0',
      toggleTaskMode: 'Ctrl+Shift+t',
    })).toEqual({
      serverPrev: ['tabPrev'],
      tabPrev: ['serverPrev'],
    });

    // Dual-slot matching & 8-slot conflict detection
    const macSlots = resolveKeyboardShortcutSlots({}, true);
    expect(matchNavigationShortcutBinding(
      { key: 'Dead', code: 'KeyI', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      macSlots,
    )).toEqual({ action: 'serverPrev', slot: 'primary', chord: 'Alt+i' });
    expect(matchNavigationShortcutBinding(
      { key: 'w', code: 'KeyW', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      macSlots,
    )).toEqual({ action: 'serverPrev', slot: 'secondary', chord: 'Ctrl+w' });
    expect(matchNavigationShortcutBinding(
      { key: 'a', code: 'KeyA', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      macSlots,
    )).toEqual({ action: 'tabPrev', slot: 'secondary', chord: 'Ctrl+a' });

    const macClearedTabPrevSecondary = resolveKeyboardShortcutSlots({ secondary: { tabPrev: null } }, true);
    expect(matchNavigationShortcutBinding(
      { key: 'a', code: 'KeyA', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      macClearedTabPrevSecondary,
    )).toBeNull();
    expect(matchNavigationShortcutBinding(
      { key: 'j', code: 'KeyJ', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      macClearedTabPrevSecondary,
    )).toEqual({ action: 'tabPrev', slot: 'primary', chord: 'Alt+j' });

    const winPrimaryClearedSecondaryBound = resolveKeyboardShortcutSlots(
      { tabPrev: null, secondary: { tabPrev: 'Ctrl+ArrowLeft' } },
      false,
    );
    expect(matchNavigationShortcutBinding(
      { key: 'j', code: 'KeyJ', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      winPrimaryClearedSecondaryBound,
    )).toBeNull();
    expect(matchNavigationShortcutBinding(
      { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      winPrimaryClearedSecondaryBound,
    )).toEqual({ action: 'tabPrev', slot: 'secondary', chord: 'Ctrl+ArrowLeft' });

    expect(matchNavigationShortcutBinding(
      { key: '0', code: 'Digit0', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      macSlots,
    )).toEqual({ action: 'subSessionCloseAll', slot: 'primary', chord: 'Ctrl+0' });

    const customCloseAllSlots = resolveKeyboardShortcutSlots({ subSessionCloseAll: 'Alt+Shift+x' }, false);
    expect(matchNavigationShortcutBinding(
      { key: '0', code: 'Digit0', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      customCloseAllSlots,
    )).toBeNull();
    expect(matchNavigationShortcutBinding(
      { key: 'X', code: 'KeyX', metaKey: false, ctrlKey: false, altKey: true, shiftKey: true },
      customCloseAllSlots,
    )).toEqual({ action: 'subSessionCloseAll', slot: 'primary', chord: 'Alt+Shift+x' });

    expect(findShortcutSlotConflicts({
      serverPrev: { primary: 'Alt+i', secondary: 'Ctrl+w' },
      serverNext: { primary: 'Alt+k', secondary: 'Ctrl+w' },
      tabPrev: { primary: 'Alt+j', secondary: 'Alt+j' },
      tabNext: { primary: 'Alt+l', secondary: null },
      subSessionCloseAll: { primary: 'Ctrl+0', secondary: 'Alt+l' },
      toggleTaskMode: { primary: 'Ctrl+Shift+t', secondary: null },
      toggleRemoteDesktop: { primary: 'Ctrl+Shift+d', secondary: null },
    })).toEqual({
      serverPrev: { secondary: [{ action: 'serverNext', slot: 'secondary' }] },
      serverNext: { secondary: [{ action: 'serverPrev', slot: 'secondary' }] },
      tabPrev: {
        primary: [{ action: 'tabPrev', slot: 'secondary' }],
        secondary: [{ action: 'tabPrev', slot: 'primary' }],
      },
      tabNext: { primary: [{ action: 'subSessionCloseAll', slot: 'secondary' }] },
      subSessionCloseAll: { secondary: [{ action: 'tabNext', slot: 'primary' }] },
    });

    // toggleTaskMode default Ctrl+Shift+T matches both uppercase 'T' and lowercase 't' on Mac and non-Mac,
    // and supports custom recorded overrides
    expect(formatShortcutKeycaps('Ctrl+Shift+t', true)).toEqual(['⌃', '⇧', 'T']);
    expect(formatShortcutKeycaps('Ctrl+Shift+t', false)).toEqual(['Ctrl', 'Shift', 'T']);
    for (const slots of [macSlots, resolveKeyboardShortcutSlots({}, false)]) {
      expect(matchNavigationShortcutBinding(
        { key: 'T', code: 'KeyT', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
        slots,
      )).toEqual({ action: 'toggleTaskMode', slot: 'primary', chord: 'Ctrl+Shift+t' });
      expect(matchNavigationShortcutBinding(
        { key: 't', code: 'KeyT', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
        slots,
      )).toEqual({ action: 'toggleTaskMode', slot: 'primary', chord: 'Ctrl+Shift+t' });
    }
    const customTaskModeSlots = resolveKeyboardShortcutSlots({ toggleTaskMode: 'Alt+t', secondary: { toggleTaskMode: 'Meta+Shift+k' } }, true);
    expect(matchNavigationShortcutBinding(
      { key: 'T', code: 'KeyT', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
      customTaskModeSlots,
    )).toBeNull();
    expect(matchNavigationShortcutBinding(
      { key: '†', code: 'KeyT', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      customTaskModeSlots,
    )).toEqual({ action: 'toggleTaskMode', slot: 'primary', chord: 'Alt+t' });
    expect(matchNavigationShortcutBinding(
      { key: 'K', code: 'KeyK', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
      customTaskModeSlots,
    )).toEqual({ action: 'toggleTaskMode', slot: 'secondary', chord: 'Meta+Shift+k' });

    // toggleRemoteDesktop default Ctrl+Shift+D matches both uppercase 'D' and lowercase 'd' on Mac and non-Mac,
    // stays distinct from macOS tabNext secondary Ctrl+D, and supports custom overrides + clear/conflict
    expect(formatShortcutKeycaps('Ctrl+Shift+d', true)).toEqual(['⌃', '⇧', 'D']);
    expect(formatShortcutKeycaps('Ctrl+Shift+d', false)).toEqual(['Ctrl', 'Shift', 'D']);
    for (const slots of [macSlots, resolveKeyboardShortcutSlots({}, false)]) {
      expect(matchNavigationShortcutBinding(
        { key: 'D', code: 'KeyD', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
        slots,
      )).toEqual({ action: 'toggleRemoteDesktop', slot: 'primary', chord: 'Ctrl+Shift+d' });
      expect(matchNavigationShortcutBinding(
        { key: 'd', code: 'KeyD', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
        slots,
      )).toEqual({ action: 'toggleRemoteDesktop', slot: 'primary', chord: 'Ctrl+Shift+d' });
    }
    expect(matchNavigationShortcutBinding(
      { key: 'd', code: 'KeyD', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      macSlots,
    )).toEqual({ action: 'tabNext', slot: 'secondary', chord: 'Ctrl+d' });

    const customRdSlots = resolveKeyboardShortcutSlots({ toggleRemoteDesktop: 'Alt+r', secondary: { toggleRemoteDesktop: 'Meta+Shift+d' } }, true);
    expect(matchNavigationShortcutBinding(
      { key: 'D', code: 'KeyD', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
      customRdSlots,
    )).toBeNull();
    expect(matchNavigationShortcutBinding(
      { key: '®', code: 'KeyR', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
      customRdSlots,
    )).toEqual({ action: 'toggleRemoteDesktop', slot: 'primary', chord: 'Alt+r' });
    expect(matchNavigationShortcutBinding(
      { key: 'D', code: 'KeyD', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
      customRdSlots,
    )).toEqual({ action: 'toggleRemoteDesktop', slot: 'secondary', chord: 'Meta+Shift+d' });
  });

  it('sorts tabs matching SessionTabs visual order (pinned first, then tabOrder) and cycles with wrap-around', () => {
    const sessions = [
      { name: 's1' },
      { name: 's2' },
      { name: 's3' },
      { name: 's4' },
    ];
    const sorted = sortSessionsByTabOrder(sessions, ['s3', 's1', 's4', 's2'], new Set(['s4']));
    expect(sorted.map((s) => s.name)).toEqual(['s4', 's3', 's1', 's2']);

    const ids = sorted.map((s) => s.name);
    expect(cycleOrderedId(ids, 's4', 1)).toBe('s3');
    expect(cycleOrderedId(ids, 's4', -1)).toBe('s2');
    expect(cycleOrderedId(ids, 's2', 1)).toBe('s4');
    expect(cycleOrderedId(ids, 's4', 2)).toBe('s1');
    expect(cycleOrderedId(ids, 's4', 3)).toBe('s2');
    expect(cycleOrderedId(ids, 's4', -2)).toBe('s1');
    expect(cycleOrderedId(ids, 's4', -3)).toBe('s3');
    expect(cycleOrderedId(ids, 's4', 0)).toBeNull();
    expect(cycleOrderedId(ids, 'missing', 1)).toBe('s4');
    expect(cycleOrderedId(ids, 'missing', 3)).toBe('s1');
    expect(cycleOrderedId(ids, 'missing', -1)).toBe('s2');
    expect(cycleOrderedId(ids, 'missing', -2)).toBe('s1');
    expect(cycleOrderedId([], 's1', 1)).toBeNull();
  });

  it('allows global navigation in composer .controls-input but blocks recorder, modals, terminals, remote desktop, and mobile', () => {
    const composer = document.createElement('div');
    composer.className = 'controls-input';
    composer.contentEditable = 'true';
    composer.tabIndex = -1;
    document.body.appendChild(composer);
    composer.focus();

    expect(canHandleGlobalNavigationShortcut(composer, composer, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(true);

    expect(canHandleGlobalNavigationShortcut(composer, composer, {
      hasBlockingOverlay: true,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(false);

    expect(canHandleGlobalNavigationShortcut(composer, composer, {
      hasBlockingOverlay: false,
      isMobile: true,
      viewMode: 'chat',
    })).toBe(false);

    // Terminal viewMode still allows app-level navigation shortcuts (highest priority)
    expect(canHandleGlobalNavigationShortcut(composer, composer, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'terminal',
    })).toBe(true);

    const recorder = document.createElement('button');
    recorder.setAttribute('data-shortcut-recording', 'true');
    document.body.appendChild(recorder);
    expect(canHandleGlobalNavigationShortcut(composer, composer, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(false);
    recorder.remove();

    const announcement = document.createElement('aside');
    announcement.className = 'feature-announcement';
    announcement.setAttribute('role', 'dialog');
    document.body.appendChild(announcement);
    expect(canHandleGlobalNavigationShortcut(composer, composer, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(true);
    announcement.remove();

    const nonModalDialog = document.createElement('div');
    nonModalDialog.setAttribute('role', 'dialog');
    nonModalDialog.setAttribute('aria-modal', 'false');
    document.body.appendChild(nonModalDialog);
    expect(canHandleGlobalNavigationShortcut(composer, composer, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(true);
    nonModalDialog.remove();

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const dialogInput = document.createElement('input');
    dialog.appendChild(dialogInput);
    document.body.appendChild(dialog);
    expect(canHandleGlobalNavigationShortcut(dialogInput, dialogInput, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(false);
    dialog.remove();

    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermTa = document.createElement('textarea');
    xtermTa.className = 'xterm-helper-textarea';
    xterm.appendChild(xtermTa);
    document.body.appendChild(xterm);
    expect(canHandleGlobalNavigationShortcut(xtermTa, xtermTa, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'terminal',
    })).toBe(true);
    xterm.remove();

    const nonXtermTa = document.createElement('textarea');
    document.body.appendChild(nonXtermTa);
    expect(canHandleGlobalNavigationShortcut(nonXtermTa, nonXtermTa, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(false);
    nonXtermTa.remove();

    const remoteCanvas = document.createElement('canvas');
    remoteCanvas.setAttribute('data-remote-desktop-surface', 'true');
    document.body.appendChild(remoteCanvas);
    expect(canHandleGlobalNavigationShortcut(remoteCanvas, remoteCanvas, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(false);
    remoteCanvas.remove();

    const standaloneInput = document.createElement('input');
    document.body.appendChild(standaloneInput);
    expect(canHandleGlobalNavigationShortcut(standaloneInput, standaloneInput, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(false);
    standaloneInput.remove();

    expect(focusComposerElement(composer, { moveCaretToEnd: true })).toBe(true);
    expect(document.activeElement).toBe(composer);
    composer.remove();
  });

  it('allows return-to-main-window shortcut in remote desktop, fullscreen, xterm, and panel editors, while blocking mobile, IME, and shortcut recording', () => {
    const remotePanel = document.createElement('div');
    remotePanel.className = 'remote-desktop-panel';
    const remoteCanvas = document.createElement('canvas');
    remoteCanvas.className = 'remote-desktop-canvas';
    remoteCanvas.setAttribute('data-remote-desktop-surface', 'true');
    remoteCanvas.tabIndex = 0;
    remotePanel.appendChild(remoteCanvas);
    document.body.appendChild(remotePanel);
    remoteCanvas.focus();

    // Active Remote Desktop control surfaces pass Ctrl+0 through instead of stealing it
    expect(canHandleReturnToMainWindowShortcut(remoteCanvas, remoteCanvas, { isMobile: false })).toBe(false);

    // Browser fullscreen on Remote Desktop panel also passes Ctrl+0 through
    const origFs = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: remotePanel });
    try {
      expect(canHandleReturnToMainWindowShortcut(remoteCanvas, remoteCanvas, { isMobile: false })).toBe(false);
    } finally {
      if (origFs) Object.defineProperty(document, 'fullscreenElement', origFs);
      else delete (document as { fullscreenElement?: Element | null }).fullscreenElement;
    }
    remotePanel.remove();

    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermTa = document.createElement('textarea');
    xtermTa.className = 'xterm-helper-textarea';
    xterm.appendChild(xtermTa);
    document.body.appendChild(xterm);
    xtermTa.focus();
    expect(canHandleReturnToMainWindowShortcut(xtermTa, xtermTa, { isMobile: false })).toBe(true);
    xterm.remove();

    const editor = document.createElement('div');
    editor.className = 'cm-editor';
    const input = document.createElement('input');
    editor.appendChild(input);
    document.body.appendChild(editor);
    input.focus();
    expect(canHandleReturnToMainWindowShortcut(input, input, { isMobile: false })).toBe(true);
    editor.remove();

    // Blocked on mobile, IME composition, and active shortcut recording
    expect(canHandleReturnToMainWindowShortcut(document.body, document.body, { isMobile: true })).toBe(false);
    expect(canHandleReturnToMainWindowShortcut(document.body, document.body, { isMobile: false, isComposing: true })).toBe(false);

    const recorder = document.createElement('button');
    recorder.setAttribute('data-shortcut-recording', 'true');
    document.body.appendChild(recorder);
    expect(canHandleReturnToMainWindowShortcut(recorder, recorder, { isMobile: false })).toBe(false);
    recorder.remove();
  });

  it('authoritatively resolves terminal vs chat view mode for focused sub-sessions without falling back to main chat', () => {
    const subWin = document.createElement('div');
    subWin.className = 'subsession-window subsession-window-active';
    subWin.setAttribute('data-subsession-id', 'sub-1');
    subWin.setAttribute('data-view-mode', 'terminal');
    const modeBtn = document.createElement('button');
    const subComposer = document.createElement('div');
    subWin.appendChild(modeBtn);
    subWin.appendChild(subComposer);
    document.body.appendChild(subWin);

    const inputRefs = new Map<string, Element>([['deck_sub_sub-1', subComposer]]);

    // Focus inside subwindow chrome (header mode button) -> terminal
    expect(resolveFocusedKeyboardViewMode({
      target: modeBtn,
      activeElement: modeBtn,
      focusedSubId: 'sub-1',
      isFocusedSubOpen: true,
      inputRefs,
      fallbackMainViewMode: 'chat',
      doc: document,
    })).toBe('terminal');

    // Focus on document.body while terminal subwindow is active -> still terminal via inputRefs/DOM
    expect(resolveFocusedKeyboardViewMode({
      target: document.body,
      activeElement: document.body,
      focusedSubId: 'sub-1',
      isFocusedSubOpen: true,
      inputRefs,
      fallbackMainViewMode: 'chat',
      doc: document,
    })).toBe('terminal');

    // Missing inputRef while subwindow is open in terminal -> DOM attribute / fail-closed still resolves terminal
    expect(resolveFocusedKeyboardViewMode({
      target: document.body,
      activeElement: document.body,
      focusedSubId: 'sub-1',
      isFocusedSubOpen: true,
      inputRefs: new Map(),
      fallbackMainViewMode: 'chat',
      doc: document,
    })).toBe('terminal');

    // Toggling subwindow to chat -> resolves chat even if main session is terminal
    subWin.setAttribute('data-view-mode', 'chat');
    expect(resolveFocusedKeyboardViewMode({
      target: subComposer,
      activeElement: subComposer,
      focusedSubId: 'sub-1',
      isFocusedSubOpen: true,
      inputRefs,
      fallbackMainViewMode: 'terminal',
      doc: document,
    })).toBe('chat');

    // Once subwindow closes -> falls back cleanly to main view mode
    expect(resolveFocusedKeyboardViewMode({
      target: document.body,
      activeElement: document.body,
      focusedSubId: 'sub-1',
      isFocusedSubOpen: false,
      inputRefs,
      fallbackMainViewMode: 'chat',
      doc: document,
    })).toBe('chat');

    subWin.remove();
  });

  it('sanitizes, formats, applies, and matches configurable sub-session quick modifiers (1..9)', () => {
    expect(DEFAULT_SUBSESSION_QUICK_MODIFIERS).toEqual(['alt']);
    expect(getDefaultSubSessionQuickModifiers()).toEqual(['alt']);
    expect(resolveSubSessionQuickModifiers(undefined)).toEqual(['alt']);
    expect(resolveSubSessionQuickModifiers({ subSessionQuickModifiers: [] })).toEqual(['alt']);

    expect(sanitizeSubSessionQuickModifiers(['shift', 'control', 'CMD', 'alt', 'ctrl'])).toEqual([
      'ctrl',
      'alt',
      'shift',
      'meta',
    ]);
    expect(sanitizeSubSessionQuickModifiers(['invalid'])).toBeUndefined();
    expect(sanitizeSubSessionQuickModifiers('alt')).toBeUndefined();

    expect(sanitizeShortcutOverrides({
      tabNext: 'Alt+ArrowRight',
      subSessionQuickModifiers: ['alt', 'ctrl'],
    })).toEqual({
      tabNext: 'Alt+ArrowRight',
      subSessionQuickModifiers: ['ctrl', 'alt'],
    });
    expect(sanitizeShortcutOverrides({
      subSessionQuickModifiers: ['bogus' as never],
    })).toEqual({});

    const withCombo = applySubSessionQuickModifiers({}, ['shift', 'ctrl']);
    expect(withCombo).toEqual({ subSessionQuickModifiers: ['ctrl', 'shift'] });
    expect(resolveSubSessionQuickModifiers(withCombo)).toEqual(['ctrl', 'shift']);
    expect(areSubSessionQuickModifiersEqual(['ctrl', 'shift'], ['shift', 'ctrl'])).toBe(true);

    const resetBack = applySubSessionQuickModifiers(withCombo, ['alt']);
    expect(resetBack).toEqual({});
    expect(applySubSessionQuickModifiers(withCombo, [])).toEqual({});

    expect(formatSubSessionQuickModifierKeycaps(['alt'], false)).toEqual(['Alt']);
    expect(formatSubSessionQuickModifierKeycaps(['ctrl', 'alt', 'shift', 'meta'], false)).toEqual([
      'Ctrl',
      'Alt',
      'Shift',
      'Win',
    ]);
    expect(formatSubSessionQuickModifierKeycaps(['ctrl', 'alt', 'shift', 'meta'], true)).toEqual([
      '⌃',
      '⌥',
      '⇧',
      '⌘',
    ]);

    // Default Alt + 1..9 (including macOS Option+1 producing e.key === '¡' with e.code === 'Digit1')
    expect(matchSubSessionQuickShortcut({
      key: '¡',
      code: 'Digit1',
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      metaKey: false,
    }, ['alt'])).toEqual({ kind: 'open', index: 0 });
    expect(matchSubSessionQuickShortcut({
      key: '9',
      code: 'Numpad9',
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      metaKey: false,
    }, ['alt'])).toEqual({ kind: 'open', index: 8 });
    // 0 is no longer hardcoded in matchSubSessionQuickShortcut; it is a normal configurable ShortcutActionId (subSessionCloseAll)
    expect(matchSubSessionQuickShortcut({
      key: 'º',
      code: 'Digit0',
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      metaKey: false,
    }, ['alt'])).toBeNull();

    // Exact modifier match: Ctrl+Shift+Digit1 must NOT fire when configured modifier is ['alt']
    expect(matchSubSessionQuickShortcut({
      key: '!',
      code: 'Digit1',
      ctrlKey: true,
      altKey: false,
      shiftKey: true,
      metaKey: false,
    }, ['alt'])).toBeNull();

    // When configured modifier is ['ctrl', 'shift'], e.code Digit1 matches even with e.key === '!'
    expect(matchSubSessionQuickShortcut({
      key: '!',
      code: 'Digit1',
      ctrlKey: true,
      altKey: false,
      shiftKey: true,
      metaKey: false,
    }, ['ctrl', 'shift'])).toEqual({ kind: 'open', index: 0 });

    // 0 remains ignored by matchSubSessionQuickShortcut regardless of modifier combo
    expect(matchSubSessionQuickShortcut({
      key: '0',
      code: 'Numpad0',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
    }, ['ctrl', 'alt'])).toBeNull();

    // IME composing is ignored
    expect(matchSubSessionQuickShortcut({
      key: '1',
      code: 'Digit1',
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      metaKey: false,
      isComposing: true,
    }, ['alt'])).toBeNull();
  });

  it('sanitizes, resolves, and applies Mac inline voice double-tap modifier overrides', () => {
    expect(DEFAULT_MAC_VOICE_INLINE_MODIFIER).toBe('shift');
    expect(resolveMacVoiceInlineModifier(undefined)).toBe('shift');
    expect(resolveMacVoiceInlineModifier({})).toBe('shift');
    expect(resolveMacVoiceInlineModifier({ macVoiceInlineModifier: 'bogus' as any })).toBe('shift');

    expect(sanitizeMacVoiceInlineModifier('ctrl')).toBe('ctrl');
    expect(sanitizeMacVoiceInlineModifier('Option')).toBe('alt');
    expect(sanitizeMacVoiceInlineModifier('cmd')).toBe('meta');
    expect(sanitizeMacVoiceInlineModifier('Shift')).toBe('shift');
    expect(sanitizeMacVoiceInlineModifier(null)).toBeNull();
    expect(sanitizeMacVoiceInlineModifier('off')).toBeNull();
    expect(sanitizeMacVoiceInlineModifier('invalid-key')).toBeUndefined();

    expect(sanitizeShortcutOverrides({ macVoiceInlineModifier: 'meta' })).toEqual({
      macVoiceInlineModifier: 'meta',
    });
    expect(sanitizeShortcutOverrides({ macVoiceInlineModifier: null })).toEqual({
      macVoiceInlineModifier: null,
    });
    expect(sanitizeShortcutOverrides({ macVoiceInlineModifier: 'bogus' })).toEqual({});

    expect(resolveMacVoiceInlineModifier({ macVoiceInlineModifier: 'ctrl' })).toBe('ctrl');
    expect(resolveMacVoiceInlineModifier({ macVoiceInlineModifier: 'alt' })).toBe('alt');
    expect(resolveMacVoiceInlineModifier({ macVoiceInlineModifier: null })).toBeNull();

    const withCtrl = applyMacVoiceInlineModifier({}, 'ctrl');
    expect(withCtrl).toEqual({ macVoiceInlineModifier: 'ctrl' });
    const withDisabled = applyMacVoiceInlineModifier(withCtrl, null);
    expect(withDisabled).toEqual({ macVoiceInlineModifier: null });
    const resetDefault = applyMacVoiceInlineModifier(withDisabled, 'shift');
    expect(resetDefault).toEqual({});
  });

  it('defaults taskPairSplitModifiers to Ctrl+Shift, sanitizes overrides, and matches Shift-shifted Digit1..9', () => {
    expect(DEFAULT_TASK_PAIR_SPLIT_MODIFIERS).toEqual(['ctrl', 'shift']);
    expect(getDefaultTaskPairSplitModifiers()).toEqual(['ctrl', 'shift']);
    expect(resolveTaskPairSplitModifiers(undefined)).toEqual(['ctrl', 'shift']);
    expect(resolveTaskPairSplitModifiers({ taskPairSplitModifiers: [] })).toEqual(['ctrl', 'shift']);

    expect(sanitizeShortcutOverrides({ taskPairSplitModifiers: ['shift', 'ctrl'] })).toEqual({
      taskPairSplitModifiers: ['ctrl', 'shift'],
    });
    expect(applyTaskPairSplitModifiers({}, ['alt', 'shift'])).toEqual({
      taskPairSplitModifiers: ['alt', 'shift'],
    });
    expect(applyTaskPairSplitModifiers({ taskPairSplitModifiers: ['alt', 'shift'] }, ['shift', 'ctrl'])).toEqual({});

    expect(formatShortcutModifierKeycaps(['ctrl', 'shift'], true, DEFAULT_TASK_PAIR_SPLIT_MODIFIERS)).toEqual(['⌃', '⇧']);
    expect(formatShortcutModifierKeycaps(['ctrl', 'shift'], false, DEFAULT_TASK_PAIR_SPLIT_MODIFIERS)).toEqual(['Ctrl', 'Shift']);

    // Shift + Digit1 emits e.key === '!' while e.code === 'Digit1'
    expect(matchTaskPairSplitQuickShortcut({
      key: '!',
      code: 'Digit1',
      ctrlKey: true,
      altKey: false,
      shiftKey: true,
      metaKey: false,
    }, ['ctrl', 'shift'])).toEqual({ kind: 'toggleSplit', index: 0 });
    expect(matchTaskPairSplitQuickShortcut({
      key: '9',
      code: 'Numpad9',
      ctrlKey: true,
      altKey: false,
      shiftKey: true,
      metaKey: false,
    }, ['ctrl', 'shift'])).toEqual({ kind: 'toggleSplit', index: 8 });
    // Plain Ctrl+1 does NOT match default task-pair split shortcut
    expect(matchTaskPairSplitQuickShortcut({
      key: '1',
      code: 'Digit1',
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }, ['ctrl', 'shift'])).toBeNull();
    // Ctrl+Shift+0 and IME composing are ignored
    expect(matchTaskPairSplitQuickShortcut({
      key: ')',
      code: 'Digit0',
      ctrlKey: true,
      altKey: false,
      shiftKey: true,
      metaKey: false,
    }, ['ctrl', 'shift'])).toBeNull();
    expect(matchTaskPairSplitQuickShortcut({
      key: '!',
      code: 'Digit1',
      ctrlKey: true,
      altKey: false,
      shiftKey: true,
      metaKey: false,
      isComposing: true,
    }, ['ctrl', 'shift'])).toBeNull();
  });

  it('defaults mainTabQuickModifiers to Ctrl, supports backward-compatible overrides, and matches Ctrl+Digit1..9 and custom Option+Digit', () => {
    expect(DEFAULT_MAIN_TAB_QUICK_MODIFIERS).toEqual(['ctrl']);
    expect(getDefaultMainTabQuickModifiers()).toEqual(['ctrl']);
    expect(resolveMainTabQuickModifiers(undefined)).toEqual(['ctrl']);
    expect(resolveMainTabQuickModifiers({ subSessionQuickModifiers: ['ctrl', 'alt'] })).toEqual(['ctrl']);
    expect(resolveMainTabQuickModifiers({ mainTabQuickModifiers: [] })).toEqual(['ctrl']);

    expect(sanitizeShortcutOverrides({ mainTabQuickModifiers: ['shift', 'ctrl'] })).toEqual({
      mainTabQuickModifiers: ['ctrl', 'shift'],
    });
    expect(applyMainTabQuickModifiers({}, ['ctrl', 'alt'])).toEqual({
      mainTabQuickModifiers: ['ctrl', 'alt'],
    });
    expect(applyMainTabQuickModifiers({ mainTabQuickModifiers: ['ctrl', 'alt'] }, ['ctrl'])).toEqual({});
    expect(areMainTabQuickModifiersEqual(['shift', 'ctrl'], ['ctrl', 'shift'])).toBe(true);
    expect(areMainTabQuickModifiersEqual(['ctrl'], ['ctrl', 'alt'])).toBe(false);

    // Default Ctrl+1..9
    expect(matchMainTabQuickShortcut({
      key: '1',
      code: 'Digit1',
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }, ['ctrl'])).toEqual({ kind: 'selectMainTab', index: 0 });
    expect(matchMainTabQuickShortcut({
      key: '9',
      code: 'Numpad9',
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }, ['ctrl'])).toEqual({ kind: 'selectMainTab', index: 8 });
    // Backward-compatible explicit ['alt'] override with macOS Option+1 producing e.key === '¡' while e.code === 'Digit1'
    expect(matchMainTabQuickShortcut({
      key: '¡',
      code: 'Digit1',
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      metaKey: false,
    }, ['alt'])).toEqual({ kind: 'selectMainTab', index: 0 });
    // Extra modifier or digit 0 or IME composing must NOT match
    expect(matchMainTabQuickShortcut({
      key: '1',
      code: 'Digit1',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
    }, ['ctrl'])).toBeNull();
    expect(matchMainTabQuickShortcut({
      key: '0',
      code: 'Digit0',
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    }, ['ctrl'])).toBeNull();
    expect(matchMainTabQuickShortcut({
      key: '1',
      code: 'Digit1',
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      isComposing: true,
    }, ['ctrl'])).toBeNull();

    expect(parseModifierDigitChord('Alt+1')).toEqual({ modifiers: ['alt'], digit: 1 });
    expect(parseModifierDigitChord('Ctrl+Shift+9')).toEqual({ modifiers: ['ctrl', 'shift'], digit: 9 });
    expect(parseModifierDigitChord('Alt+0')).toBeNull();
    expect(parseModifierDigitChord('Alt+j')).toBeNull();
  });

  it('defaults serverQuickModifiers to Meta (Cmd/Win), supports overrides/reset, and matches Meta+Digit1..9 and custom modifiers', () => {
    expect(DEFAULT_SERVER_QUICK_MODIFIERS).toEqual(['meta']);
    expect(getDefaultServerQuickModifiers()).toEqual(['meta']);
    expect(resolveServerQuickModifiers(undefined)).toEqual(['meta']);
    expect(resolveServerQuickModifiers({ mainTabQuickModifiers: ['ctrl', 'alt'] })).toEqual(['meta']);
    expect(resolveServerQuickModifiers({ serverQuickModifiers: [] })).toEqual(['meta']);

    expect(sanitizeShortcutOverrides({ serverQuickModifiers: ['ctrl', 'meta'] })).toEqual({
      serverQuickModifiers: ['ctrl', 'meta'],
    });
    expect(applyServerQuickModifiers({}, ['ctrl', 'alt'])).toEqual({
      serverQuickModifiers: ['ctrl', 'alt'],
    });
    expect(applyServerQuickModifiers({ serverQuickModifiers: ['ctrl', 'alt'] }, ['meta'])).toEqual({});
    expect(areServerQuickModifiersEqual(['meta'], ['meta'])).toBe(true);
    expect(areServerQuickModifiersEqual(['meta'], ['ctrl', 'alt'])).toBe(false);

    // Default Cmd/Win+1..9
    expect(matchServerQuickShortcut({
      key: '1',
      code: 'Digit1',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: true,
    }, ['meta'])).toEqual({ kind: 'selectServer', index: 0 });
    expect(matchServerQuickShortcut({
      key: '9',
      code: 'Numpad9',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: true,
    }, ['meta'])).toEqual({ kind: 'selectServer', index: 8 });
    // Custom modifiers + digit rejection rules
    expect(matchServerQuickShortcut({
      key: '2',
      code: 'Digit2',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
    }, ['ctrl', 'alt'])).toEqual({ kind: 'selectServer', index: 1 });
    expect(matchServerQuickShortcut({
      key: '0',
      code: 'Digit0',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: true,
    }, ['meta'])).toBeNull();
    expect(matchServerQuickShortcut({
      key: '1',
      code: 'Digit1',
      ctrlKey: false,
      altKey: true,
      shiftKey: false,
      metaKey: true,
    }, ['meta'])).toBeNull();
    expect(matchServerQuickShortcut({
      key: '1',
      code: 'Digit1',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: true,
      isComposing: true,
    }, ['meta'])).toBeNull();
  });

  it('allows non-text input controls and non-modal aria-modal="false" dialogs while blocking text inputs and modals', () => {
    const panel = document.createElement('div');
    panel.className = 'floating-panel';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    const radio = document.createElement('input');
    radio.type = 'radio';
    const btnInput = document.createElement('input');
    btnInput.type = 'button';
    const rangeInput = document.createElement('input');
    rangeInput.type = 'range';

    const textInput = document.createElement('input');
    textInput.type = 'text';
    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    const defaultInput = document.createElement('input');
    const selectEl = document.createElement('select');
    const textareaEl = document.createElement('textarea');

    panel.append(checkbox, radio, btnInput, rangeInput, textInput, searchInput, defaultInput, selectEl, textareaEl);
    document.body.appendChild(panel);

    for (const nonText of [checkbox, radio, btnInput, rangeInput]) {
      nonText.focus();
      expect(canHandleGlobalNavigationShortcut(nonText, nonText, {
        hasBlockingOverlay: false,
        isMobile: false,
        viewMode: 'chat',
      })).toBe(true);
    }

    for (const textCtrl of [textInput, searchInput, defaultInput, selectEl, textareaEl]) {
      textCtrl.focus();
      expect(canHandleGlobalNavigationShortcut(textCtrl, textCtrl, {
        hasBlockingOverlay: false,
        isMobile: false,
        viewMode: 'chat',
      })).toBe(false);
    }

    const miniChatFloat = document.createElement('div');
    miniChatFloat.className = 'cloud-docs-mini-chat';
    miniChatFloat.setAttribute('role', 'dialog');
    miniChatFloat.setAttribute('aria-modal', 'false');
    const floatBtn = document.createElement('button');
    miniChatFloat.appendChild(floatBtn);
    panel.appendChild(miniChatFloat);
    floatBtn.focus();
    expect(canHandleGlobalNavigationShortcut(floatBtn, floatBtn, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(true);

    const realModal = document.createElement('div');
    realModal.setAttribute('role', 'dialog');
    realModal.setAttribute('aria-modal', 'true');
    document.body.appendChild(realModal);
    expect(canHandleGlobalNavigationShortcut(floatBtn, floatBtn, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(false);

    realModal.remove();
    panel.remove();
  });

  it('resolves non-terminal .floating-panel focus to chat even with an open shell sub-session or terminal main mode, while keeping terminal/RD surfaces terminal', () => {
    const floatingPanel = document.createElement('div');
    floatingPanel.className = 'floating-panel';
    const fbButton = document.createElement('button');
    const fbCheckbox = document.createElement('input');
    fbCheckbox.type = 'checkbox';
    floatingPanel.append(fbButton, fbCheckbox);

    const rdPanel = document.createElement('div');
    rdPanel.className = 'remote-desktop-panel';
    const rdBtn = document.createElement('button');
    rdPanel.appendChild(rdBtn);
    floatingPanel.appendChild(rdPanel);

    const xtermWrap = document.createElement('div');
    xtermWrap.className = 'xterm';
    const xtermTa = document.createElement('textarea');
    xtermTa.className = 'xterm-helper-textarea';
    xtermWrap.appendChild(xtermTa);
    floatingPanel.appendChild(xtermWrap);

    const subWin = document.createElement('div');
    subWin.className = 'subsession-window subsession-window-active';
    subWin.setAttribute('data-subsession-id', 'sub-shell');
    subWin.setAttribute('data-view-mode', 'terminal');
    const subBtn = document.createElement('button');
    subWin.appendChild(subBtn);

    document.body.append(floatingPanel, subWin);

    for (const el of [fbButton, fbCheckbox]) {
      el.focus();
      expect(resolveFocusedKeyboardViewMode({
        target: el,
        activeElement: el,
        focusedSubId: 'sub-shell',
        isFocusedSubOpen: true,
        focusedSubType: 'shell',
        focusedSubSessionName: 'deck_sub_shell',
        inputRefs: new Map(),
        fallbackMainViewMode: 'terminal',
        doc: document,
      })).toBe('chat');
    }

    // Focus inside .subsession-window[data-view-mode="terminal"] stays 'terminal'
    subBtn.focus();
    expect(resolveFocusedKeyboardViewMode({
      target: subBtn,
      activeElement: subBtn,
      focusedSubId: 'sub-shell',
      isFocusedSubOpen: true,
      focusedSubType: 'shell',
      focusedSubSessionName: 'deck_sub_shell',
      inputRefs: new Map(),
      fallbackMainViewMode: 'chat',
      doc: document,
    })).toBe('terminal');

    // Focus inside .remote-desktop-panel or .xterm inside .floating-panel must NOT be promoted to 'chat'
    rdBtn.focus();
    expect(resolveFocusedKeyboardViewMode({
      target: rdBtn,
      activeElement: rdBtn,
      focusedSubId: null,
      isFocusedSubOpen: false,
      inputRefs: new Map(),
      fallbackMainViewMode: 'terminal',
      doc: document,
    })).toBe('terminal');
    expect(canHandleGlobalNavigationShortcut(rdBtn, rdBtn, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'chat',
    })).toBe(false);

    xtermTa.focus();
    expect(resolveFocusedKeyboardViewMode({
      target: xtermTa,
      activeElement: xtermTa,
      focusedSubId: null,
      isFocusedSubOpen: false,
      inputRefs: new Map(),
      fallbackMainViewMode: 'terminal',
      doc: document,
    })).toBe('terminal');
    expect(canHandleGlobalNavigationShortcut(xtermTa, xtermTa, {
      hasBlockingOverlay: false,
      isMobile: false,
      viewMode: 'terminal',
    })).toBe(true);

    floatingPanel.remove();
    subWin.remove();
  });

  it('matches Cmd+, on macOS and Ctrl+, on non-macOS while rejecting IME and shortcut recording', () => {
    expect(matchesOpenSettingsShortcut({ key: ',', code: 'Comma', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true)).toBe(true);
    expect(matchesOpenSettingsShortcut({ key: 'Process', code: 'Comma', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true)).toBe(true);
    expect(matchesOpenSettingsShortcut({ key: ',', code: 'Comma', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, true)).toBe(false);
    expect(matchesOpenSettingsShortcut({ key: ',', code: 'Comma', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, false)).toBe(true);
    expect(matchesOpenSettingsShortcut({ key: ',', code: 'Comma', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, false)).toBe(false);
    expect(matchesOpenSettingsShortcut({ key: ',', code: 'Comma', metaKey: true, ctrlKey: false, altKey: true, shiftKey: false }, true)).toBe(false);
    expect(matchesOpenSettingsShortcut({ key: ',', code: 'Comma', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }, true)).toBe(false);
    expect(matchesOpenSettingsShortcut({ key: ',', code: 'Comma', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: true }, true)).toBe(false);
    expect(matchesOpenSettingsShortcut({ key: ',', code: 'Comma', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, keyCode: 229 }, true)).toBe(false);

    const composer = document.createElement('div');
    composer.className = 'controls-input';
    document.body.appendChild(composer);
    const xterm = document.createElement('textarea');
    xterm.className = 'xterm-helper-textarea';
    document.body.appendChild(xterm);
    expect(canHandleOpenSettingsShortcut(composer, composer)).toBe(true);
    expect(canHandleOpenSettingsShortcut(xterm, xterm)).toBe(true);
    expect(canHandleOpenSettingsShortcut(composer, composer, { isComposing: true })).toBe(false);

    const recorder = document.createElement('button');
    recorder.setAttribute('data-shortcut-recording', 'true');
    document.body.appendChild(recorder);
    expect(canHandleOpenSettingsShortcut(recorder, recorder)).toBe(false);
    expect(canHandleOpenSettingsShortcut(composer, composer)).toBe(false);

    composer.remove();
    xterm.remove();
    recorder.remove();
  });

  it('allows toggleTaskMode in Workspace, composer, terminals, and Task Mode while blocking mobile, IME, shortcut recording, and modal dialogs', () => {
    const composer = document.createElement('div');
    composer.className = 'controls-input';
    composer.contentEditable = 'true';
    document.body.appendChild(composer);
    composer.focus();

    expect(canHandleToggleTaskModeShortcut(composer, composer, {
      hasBlockingOverlay: false,
      isMobile: false,
    })).toBe(true);

    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermTa = document.createElement('textarea');
    xtermTa.className = 'xterm-helper-textarea';
    xterm.appendChild(xtermTa);
    document.body.appendChild(xterm);
    xtermTa.focus();
    expect(canHandleToggleTaskModeShortcut(xtermTa, xtermTa, {
      hasBlockingOverlay: false,
      isMobile: false,
    })).toBe(true);
    xterm.remove();

    expect(canHandleToggleTaskModeShortcut(document.body, document.body, {
      hasBlockingOverlay: false,
      isMobile: true,
    })).toBe(false);
    expect(canHandleToggleTaskModeShortcut(composer, composer, {
      hasBlockingOverlay: false,
      isMobile: false,
      isComposing: true,
    })).toBe(false);
    expect(canHandleToggleTaskModeShortcut(composer, composer, {
      hasBlockingOverlay: true,
      isMobile: false,
    })).toBe(false);

    const recorder = document.createElement('button');
    recorder.setAttribute('data-shortcut-recording', 'true');
    document.body.appendChild(recorder);
    expect(canHandleToggleTaskModeShortcut(recorder, recorder, {
      hasBlockingOverlay: false,
      isMobile: false,
    })).toBe(false);
    recorder.remove();

    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const modalInput = document.createElement('input');
    modal.appendChild(modalInput);
    document.body.appendChild(modal);
    modalInput.focus();
    expect(canHandleToggleTaskModeShortcut(modalInput, modalInput, {
      hasBlockingOverlay: false,
      isMobile: false,
    })).toBe(false);
    modal.remove();

    composer.remove();
  });

  it('allows toggleRemoteDesktop in Workspace, composer, terminals, and Remote Desktop / Wall surfaces while blocking mobile, IME, recording, and modal dialogs', () => {
    const composer = document.createElement('div');
    composer.className = 'controls-input';
    composer.contentEditable = 'true';
    document.body.appendChild(composer);
    composer.focus();

    expect(canHandleToggleRemoteDesktopShortcut(composer, composer, {
      hasBlockingOverlay: false,
      isMobile: false,
    })).toBe(true);

    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermTa = document.createElement('textarea');
    xtermTa.className = 'xterm-helper-textarea';
    xterm.appendChild(xtermTa);
    document.body.appendChild(xterm);
    xtermTa.focus();
    expect(canHandleToggleRemoteDesktopShortcut(xtermTa, xtermTa, {
      hasBlockingOverlay: false,
      isMobile: false,
    })).toBe(true);
    xterm.remove();

    const rdWin = document.createElement('div');
    rdWin.className = 'remote-desktop-workspace-window';
    const rdCanvas = document.createElement('canvas');
    rdCanvas.className = 'remote-desktop-canvas';
    rdCanvas.setAttribute('data-remote-desktop-surface', 'true');
    rdCanvas.tabIndex = 0;
    rdWin.appendChild(rdCanvas);
    document.body.appendChild(rdWin);
    rdCanvas.focus();
    expect(canHandleToggleRemoteDesktopShortcut(rdCanvas, rdCanvas, {
      hasBlockingOverlay: false,
      isMobile: false,
    })).toBe(false);

    // While active RD capture is engaged on body, app shortcuts defer to the remote host.
    const rdToken = Symbol('rd-shortcut-test');
    acquireRemoteDesktopCapture(rdToken);
    try {
      expect(canHandleOpenSettingsShortcut(document.body, document.body)).toBe(false);
      expect(canHandleToggleTaskModeShortcut(document.body, document.body, {
        hasBlockingOverlay: false,
        isMobile: false,
      })).toBe(false);
      expect(canHandleToggleRemoteDesktopShortcut(document.body, document.body, {
        hasBlockingOverlay: false,
        isMobile: false,
      })).toBe(false);
      expect(canHandleReturnToMainWindowShortcut(document.body, document.body, { isMobile: false })).toBe(false);
      // External composer stays usable even if a sibling RD tab registered capture.
      expect(canHandleOpenSettingsShortcut(composer, composer)).toBe(true);
    } finally {
      resetRemoteDesktopCaptureForTests();
    }

    // Wall picker uses aria-modal="false" and must not act as a blocking dialog
    const wallWin = document.createElement('div');
    wallWin.className = 'remote-desktop-wall-window';
    const wallPicker = document.createElement('div');
    wallPicker.setAttribute('role', 'dialog');
    wallPicker.setAttribute('aria-modal', 'false');
    const wallBtn = document.createElement('button');
    wallPicker.appendChild(wallBtn);
    wallWin.appendChild(wallPicker);
    document.body.appendChild(wallWin);
    wallBtn.focus();
    expect(canHandleToggleRemoteDesktopShortcut(wallBtn, wallBtn, {
      hasBlockingOverlay: false,
      isMobile: false,
    })).toBe(true);
    wallWin.remove();

    expect(canHandleToggleRemoteDesktopShortcut(rdCanvas, rdCanvas, {
      hasBlockingOverlay: false,
      isMobile: true,
    })).toBe(false);
    expect(canHandleToggleRemoteDesktopShortcut(rdCanvas, rdCanvas, {
      hasBlockingOverlay: false,
      isMobile: false,
      isComposing: true,
    })).toBe(false);
    expect(canHandleToggleRemoteDesktopShortcut(rdCanvas, rdCanvas, {
      hasBlockingOverlay: true,
      isMobile: false,
    })).toBe(false);

    const recorder = document.createElement('button');
    recorder.setAttribute('data-shortcut-recording', 'true');
    document.body.appendChild(recorder);
    expect(canHandleToggleRemoteDesktopShortcut(recorder, recorder, {
      hasBlockingOverlay: false,
      isMobile: false,
    })).toBe(false);
    recorder.remove();

    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const modalInput = document.createElement('input');
    modal.appendChild(modalInput);
    document.body.appendChild(modal);
    modalInput.focus();
    expect(canHandleToggleRemoteDesktopShortcut(modalInput, modalInput, {
      hasBlockingOverlay: false,
      isMobile: false,
    })).toBe(false);
    modal.remove();

    rdWin.remove();
    composer.remove();
  });

  it('allows standalone Remote Desktop tab shortcuts on RD surfaces and fullscreen while blocking forms, pickers, modals, and IME', () => {
    const rdPanel = document.createElement('div');
    rdPanel.className = 'remote-desktop-panel';
    rdPanel.setAttribute('data-remote-desktop-surface', 'true');
    const stage = document.createElement('div');
    stage.className = 'remote-desktop-stage';
    stage.tabIndex = 0;
    rdPanel.appendChild(stage);
    document.body.appendChild(rdPanel);
    stage.focus();

    expect(canHandleStandaloneRemoteDesktopTabShortcut(stage, stage)).toBe(true);
    expect(canHandleStandaloneRemoteDesktopTabShortcut(stage, stage, { isComposing: true })).toBe(false);
    expect(canHandleStandaloneRemoteDesktopTabShortcut(stage, stage, { hasBlockingOverlay: true })).toBe(false);

    const localInput = document.createElement('input');
    rdPanel.appendChild(localInput);
    localInput.focus();
    expect(canHandleStandaloneRemoteDesktopTabShortcut(localInput, localInput)).toBe(false);

    const selectEl = document.createElement('select');
    document.body.appendChild(selectEl);
    selectEl.focus();
    expect(canHandleStandaloneRemoteDesktopTabShortcut(selectEl, selectEl)).toBe(false);
    selectEl.remove();

    const picker = document.createElement('div');
    picker.className = 'controlled-node-quick-menu';
    const pickerBtn = document.createElement('button');
    picker.appendChild(pickerBtn);
    document.body.appendChild(picker);
    pickerBtn.focus();
    expect(canHandleStandaloneRemoteDesktopTabShortcut(pickerBtn, pickerBtn)).toBe(false);
    picker.remove();

    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    expect(canHandleStandaloneRemoteDesktopTabShortcut(stage, stage)).toBe(false);
    modal.remove();

    rdPanel.remove();
  });

  it('allows sidebar toggle and reserved app shortcuts inside xterm while passing unbound slots and normal shell keys', () => {
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermTa = document.createElement('textarea');
    xtermTa.className = 'xterm-helper-textarea';
    xterm.appendChild(xtermTa);
    document.body.appendChild(xterm);
    xtermTa.focus();

    expect(matchesSidebarToggleShortcut({ key: 'b', code: 'KeyB', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, false)).toBe(true);
    expect(matchesSidebarToggleShortcut({ key: 'b', code: 'KeyB', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }, false)).toBe(false);
    expect(matchesSidebarToggleShortcut({ key: 'b', code: 'KeyB', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }, true)).toBe(true);
    expect(matchesSidebarToggleShortcut({ key: 'b', code: 'KeyB', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, true)).toBe(false);
    expect(matchesSidebarToggleShortcut({ key: 'b', code: 'KeyB', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }, false)).toBe(false);
    expect(canHandleSidebarToggleShortcut(xtermTa, xtermTa, { isMobile: false, hasBlockingOverlay: false })).toBe(true);

    // Non-xterm textarea, Remote Desktop surface, and shortcut recorder remain blocked
    const plainTa = document.createElement('textarea');
    document.body.appendChild(plainTa);
    expect(canHandleSidebarToggleShortcut(plainTa, plainTa, { isMobile: false, hasBlockingOverlay: false })).toBe(false);
    plainTa.remove();

    const rdCanvas = document.createElement('canvas');
    rdCanvas.className = 'remote-desktop-canvas';
    document.body.appendChild(rdCanvas);
    expect(canHandleSidebarToggleShortcut(rdCanvas, rdCanvas, { isMobile: false, hasBlockingOverlay: false })).toBe(false);
    rdCanvas.remove();

    // Default active shortcuts reserve Alt+L, Alt+1, Ctrl+1, Ctrl+Shift+1, Ctrl+0, Ctrl+Shift+T, Ctrl+Shift+D, Ctrl+B, Ctrl+,
    setActiveAppShortcutConfig(null);
    expect(matchesReservedAppShortcutForTerminal({ key: 'l', code: 'KeyL', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(true);
    expect(matchesReservedAppShortcutForTerminal({ key: '1', code: 'Digit1', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(true);
    expect(matchesReservedAppShortcutForTerminal({ key: '1', code: 'Digit1', altKey: false, ctrlKey: true, shiftKey: false, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(true);
    expect(matchesReservedAppShortcutForTerminal({ key: '!', code: 'Digit1', altKey: false, ctrlKey: true, shiftKey: true, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(true);
    expect(matchesReservedAppShortcutForTerminal({ key: '0', code: 'Digit0', altKey: false, ctrlKey: true, shiftKey: false, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(true);
    expect(matchesReservedAppShortcutForTerminal({ key: 'T', code: 'KeyT', altKey: false, ctrlKey: true, shiftKey: true, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(true);
    expect(matchesReservedAppShortcutForTerminal({ key: 'D', code: 'KeyD', altKey: false, ctrlKey: true, shiftKey: true, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(true);
    expect(matchesReservedAppShortcutForTerminal({ key: 'b', code: 'KeyB', altKey: false, ctrlKey: true, shiftKey: false, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(true);

    // Normal shell control keys (Ctrl+C, Ctrl+Z, Ctrl+L) must NOT be reserved
    expect(matchesReservedAppShortcutForTerminal({ key: 'c', code: 'KeyC', altKey: false, ctrlKey: true, shiftKey: false, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(false);
    expect(matchesReservedAppShortcutForTerminal({ key: 'z', code: 'KeyZ', altKey: false, ctrlKey: true, shiftKey: false, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(false);
    expect(matchesReservedAppShortcutForTerminal({ key: 'l', code: 'KeyL', altKey: false, ctrlKey: true, shiftKey: false, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(false);

    // Explicitly cleared slot (`subSessionCloseAll: null`) lets Ctrl+0 pass through to xterm
    const slots = {
      serverPrev: { primary: 'Alt+i', secondary: null },
      serverNext: { primary: 'Alt+k', secondary: null },
      tabPrev: { primary: 'Alt+j', secondary: null },
      tabNext: { primary: 'Alt+l', secondary: null },
      subSessionCloseAll: { primary: null, secondary: null },
      toggleTaskMode: { primary: 'Ctrl+Shift+t', secondary: null },
      toggleRemoteDesktop: { primary: 'Ctrl+Shift+d', secondary: null },
    };
    setActiveAppShortcutConfig({
      slots,
      subSessionQuickModifiers: ['alt'],
      taskPairSplitModifiers: ['ctrl', 'shift'],
      mainTabQuickModifiers: ['ctrl'],
      serverQuickModifiers: ['meta'],
      isMobile: false,
      hasBlockingOverlay: false,
    });
    expect(matchesReservedAppShortcutForTerminal({ key: '1', code: 'Digit1', altKey: false, ctrlKey: false, shiftKey: false, metaKey: true, target: xtermTa } as unknown as KeyboardEvent)).toBe(true);
    expect(matchesReservedAppShortcutForTerminal({ key: '0', code: 'Digit0', altKey: false, ctrlKey: true, shiftKey: false, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(false);
    // Shortcut recording suppresses reservation
    const recorder = document.createElement('button');
    recorder.setAttribute('data-shortcut-recording', 'true');
    document.body.appendChild(recorder);
    expect(matchesReservedAppShortcutForTerminal({ key: 'l', code: 'KeyL', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(false);
    recorder.remove();

    setActiveAppShortcutConfig(null);
    // On macOS, fixed sidebar toggle reserves Cmd+B while leaving Ctrl+B free for emacs/shell cursor-backward
    const origNavPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    try {
      expect(matchesReservedAppShortcutForTerminal({ key: 'b', code: 'KeyB', altKey: false, ctrlKey: true, shiftKey: false, metaKey: false, target: xtermTa } as unknown as KeyboardEvent)).toBe(false);
      expect(matchesReservedAppShortcutForTerminal({ key: 'b', code: 'KeyB', altKey: false, ctrlKey: false, shiftKey: false, metaKey: true, target: xtermTa } as unknown as KeyboardEvent)).toBe(true);
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: origNavPlatform });
    }
    xterm.remove();
  });

  it('prefers focused sub-session authoritative sessionName over legacy deck_sub_id synthesis', () => {
    expect(resolveFocusedFallbackSessionName({
      focusedSubId: 'sub123',
      focusedSubSessionName: 'deck_proj_custom_w1',
      activeSession: 'deck_main',
    })).toBe('deck_proj_custom_w1');

    expect(resolveFocusedFallbackSessionName({
      focusedSubId: 'sub123',
      focusedSubSessionName: null,
      activeSession: 'deck_main',
    })).toBe('deck_sub_sub123');

    expect(resolveFocusedFallbackSessionName({
      focusedSubId: null,
      focusedSubSessionName: 'deck_proj_custom_w1',
      activeSession: 'deck_main',
    })).toBe('deck_main');
  });

  it('matches platform-specific desktop terminal paste shortcuts while keeping Mac Ctrl+V free', () => {
    const origPlatform = navigator.platform;
    try {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
      expect(matchesDesktopTerminalPasteShortcut({ key: 'v', code: 'KeyV', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(true);
      expect(matchesDesktopTerminalPasteShortcut({ key: 'V', code: 'KeyV', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true })).toBe(true);
      expect(matchesDesktopTerminalPasteShortcut({ key: 'v', code: 'KeyV', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false })).toBe(false);
      expect(matchesDesktopTerminalPasteShortcut({ key: 'v', code: 'KeyV', ctrlKey: true, metaKey: false, altKey: true, shiftKey: false })).toBe(false);

      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
      expect(matchesDesktopTerminalPasteShortcut({ key: 'v', code: 'KeyV', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false })).toBe(true);
      expect(matchesDesktopTerminalPasteShortcut({ key: 'V', code: 'KeyV', ctrlKey: false, metaKey: true, altKey: false, shiftKey: true })).toBe(true);
      expect(matchesDesktopTerminalPasteShortcut({ key: 'v', code: 'KeyV', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe(false);
      expect(matchesDesktopTerminalPasteShortcut({ key: 'v', code: 'KeyV', ctrlKey: false, metaKey: true, altKey: true, shiftKey: false })).toBe(false);
    } finally {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: origPlatform });
    }
  });

  it('distinguishes neutral/stale focus from protected overlays, panels, and non-composer inputs during navigation guard reassertion', () => {
    const composer = document.createElement('div');
    composer.className = 'controls-input';
    composer.setAttribute('contenteditable', 'true');
    document.body.appendChild(composer);

    expect(isNeutralActiveElement(null)).toBe(true);
    expect(isNeutralActiveElement(document.body)).toBe(true);
    expect(isNeutralActiveElement(document.documentElement)).toBe(true);
    expect(canReassertNavigationComposerFocus(document.body, composer)).toBe(true);

    // Recoverable pre-switch navigation button, xterm textarea, or hidden inactive pane element
    const navBtn = document.createElement('button');
    document.body.appendChild(navBtn);
    expect(isProtectedFocusTarget(navBtn)).toBe(false);
    expect(canReassertNavigationComposerFocus(navBtn, composer)).toBe(true);

    const xtermTa = document.createElement('textarea');
    xtermTa.className = 'xterm-helper-textarea';
    document.body.appendChild(xtermTa);
    expect(isProtectedFocusTarget(xtermTa)).toBe(false);
    expect(canReassertNavigationComposerFocus(xtermTa, composer)).toBe(true);

    const hiddenPane = document.createElement('div');
    hiddenPane.className = 'session-pane-inactive';
    const hiddenInput = document.createElement('input');
    hiddenPane.appendChild(hiddenInput);
    document.body.appendChild(hiddenPane);
    expect(isProtectedFocusTarget(hiddenInput)).toBe(false);
    expect(canReassertNavigationComposerFocus(hiddenInput, composer)).toBe(true);

    // Protected controls: floating panel, dialog, shortcut recorder, plain input, non-composer editor
    const floatingPanel = document.createElement('div');
    floatingPanel.className = 'floating-panel';
    const panelBtn = document.createElement('button');
    floatingPanel.appendChild(panelBtn);
    document.body.appendChild(floatingPanel);
    expect(isProtectedFocusTarget(panelBtn)).toBe(true);
    expect(canReassertNavigationComposerFocus(panelBtn, composer)).toBe(false);

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const dialogBtn = document.createElement('button');
    dialog.appendChild(dialogBtn);
    document.body.appendChild(dialog);
    expect(isProtectedFocusTarget(dialogBtn)).toBe(true);
    expect(canReassertNavigationComposerFocus(dialogBtn, composer)).toBe(false);

    const plainInput = document.createElement('input');
    document.body.appendChild(plainInput);
    expect(isProtectedFocusTarget(plainInput)).toBe(true);
    expect(canReassertNavigationComposerFocus(plainInput, composer)).toBe(false);

    const recorderBtn = document.createElement('button');
    recorderBtn.setAttribute('data-shortcut-recording', 'true');
    document.body.appendChild(recorderBtn);
    expect(isProtectedFocusTarget(recorderBtn)).toBe(true);
    expect(canReassertNavigationComposerFocus(recorderBtn, composer)).toBe(false);

    // Already focused or disconnected target -> false
    composer.focus();
    expect(canReassertNavigationComposerFocus(composer, composer)).toBe(false);
    composer.remove();
    expect(canReassertNavigationComposerFocus(document.body, composer)).toBe(false);

    navBtn.remove();
    xtermTa.remove();
    hiddenPane.remove();
    floatingPanel.remove();
    dialog.remove();
    plainInput.remove();
    recorderBtn.remove();
  });
});
