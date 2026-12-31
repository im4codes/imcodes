/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireRemoteDesktopCapture,
  createFallbackShortcutTracker,
  createRemoteDesktopCaptureController,
  isRemoteDesktopCaptureActive,
  isRemoteDesktopControlSurfaceElement,
  isRemoteDesktopImeInputElement,
  releaseRemoteDesktopCapture,
  resetRemoteDesktopCaptureForTests,
  resolveFallbackChordModifiers,
  shouldCaptureRemoteDesktopForFocus,
  shouldForwardFallbackRemoteDesktopShortcut,
} from '../src/remote-desktop-capture-coordinator.js';

describe('remote-desktop-capture-coordinator', () => {
  const setRemoteDesktopCapture = vi.fn(() => Promise.resolve(true));

  beforeEach(() => {
    resetRemoteDesktopCaptureForTests();
    setRemoteDesktopCapture.mockClear();
    (window as unknown as Record<string, unknown>).__IMCODES_PC_APP__ = {
      isElectron: true,
      shortcuts: { setRemoteDesktopCapture },
    };
  });

  afterEach(() => {
    resetRemoteDesktopCaptureForTests();
    delete (window as unknown as Record<string, unknown>).__IMCODES_PC_APP__;
    document.body.innerHTML = '';
  });

  it('ref-counts multi-tab acquire/release on 0 <-> >0 transitions and ignores duplicate release', () => {
    const tabA = Symbol('tabA');
    const tabB = Symbol('tabB');

    expect(isRemoteDesktopCaptureActive()).toBe(false);
    acquireRemoteDesktopCapture(tabA);
    expect(isRemoteDesktopCaptureActive()).toBe(true);
    expect(setRemoteDesktopCapture).toHaveBeenCalledTimes(1);
    expect(setRemoteDesktopCapture).toHaveBeenLastCalledWith(true);

    // Second tab opens: no redundant IPC toggle.
    acquireRemoteDesktopCapture(tabB);
    expect(isRemoteDesktopCaptureActive()).toBe(true);
    expect(setRemoteDesktopCapture).toHaveBeenCalledTimes(1);

    // Releasing Tab A while Tab B remains active MUST keep capture ON.
    releaseRemoteDesktopCapture(tabA);
    expect(isRemoteDesktopCaptureActive()).toBe(true);
    expect(setRemoteDesktopCapture).toHaveBeenCalledTimes(1);

    // Double-releasing Tab A is idempotent.
    releaseRemoteDesktopCapture(tabA);
    expect(isRemoteDesktopCaptureActive()).toBe(true);
    expect(setRemoteDesktopCapture).toHaveBeenCalledTimes(1);

    // Releasing last tab turns capture OFF.
    releaseRemoteDesktopCapture(tabB);
    expect(isRemoteDesktopCaptureActive()).toBe(false);
    expect(setRemoteDesktopCapture).toHaveBeenCalledTimes(2);
    expect(setRemoteDesktopCapture).toHaveBeenLastCalledWith(false);
  });

  it('evaluates focus eligibility accurately across RD surface, body, toolbar, external inputs, modals, and local overlays', () => {
    const panel = document.createElement('div');
    panel.className = 'remote-desktop-panel';
    const stage = document.createElement('div');
    stage.className = 'remote-desktop-canvas';
    stage.tabIndex = 0;
    const toolbarBtn = document.createElement('button');
    const localInput = document.createElement('input');
    const miniChat = document.createElement('div');
    miniChat.className = 'cloud-docs-main-chat-float';
    const miniChatInput = document.createElement('button');
    miniChat.appendChild(miniChatInput);
    const fileDrawer = document.createElement('div');
    fileDrawer.className = 'remote-desktop-file-drawer';
    const drawerBtn = document.createElement('button');
    fileDrawer.appendChild(drawerBtn);
    const ime = document.createElement('input');
    panel.append(stage, toolbarBtn, localInput, miniChat, fileDrawer, ime);
    document.body.appendChild(panel);

    const externalComposer = document.createElement('div');
    externalComposer.className = 'controls-input';
    externalComposer.contentEditable = 'true';
    document.body.appendChild(externalComposer);

    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermTa = document.createElement('textarea');
    xtermTa.className = 'xterm-helper-textarea';
    xterm.appendChild(xtermTa);
    document.body.appendChild(xterm);

    const base = {
      isSurfaceVisible: true,
      mobileTextOpen: false,
      panelEl: panel,
      stageEl: stage,
      imeEl: ime,
      doc: document,
    };

    // Visible with body/null/stage/toolbar/IME -> captures immediately (even before canvas click).
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: document.body })).toBe(true);
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: null })).toBe(true);
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: stage })).toBe(true);
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: toolbarBtn })).toBe(true);
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: ime })).toBe(true);

    // Hidden or mobile text input open -> releases capture.
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, isSurfaceVisible: false, activeElement: stage })).toBe(false);
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, mobileTextOpen: true, activeElement: stage })).toBe(false);

    // External controls & local RD inputs/overlays -> releases capture.
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: externalComposer })).toBe(false);
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: xtermTa })).toBe(false);
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: localInput })).toBe(false);
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: miniChatInput })).toBe(false);
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: drawerBtn })).toBe(false);

    // Blocking modal / shortcut recorder anywhere in document -> releases capture.
    const modal = document.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: stage })).toBe(false);
    modal.remove();

    const recorder = document.createElement('button');
    recorder.setAttribute('data-shortcut-recording', 'true');
    document.body.appendChild(recorder);
    expect(shouldCaptureRemoteDesktopForFocus({ ...base, activeElement: stage })).toBe(false);
    recorder.remove();
  });

  it('forwards modifier chords and F5 from body/toolbar while leaving bare toolbar keys, stage events, and IME alone', () => {
    const panel = document.createElement('div');
    panel.className = 'remote-desktop-panel';
    const stage = document.createElement('div');
    stage.className = 'remote-desktop-canvas';
    const toolbarBtn = document.createElement('button');
    panel.append(stage, toolbarBtn);
    document.body.appendChild(panel);

    const opts = {
      shouldCapture: true,
      panelEl: panel,
      stageEl: stage,
      activeElement: toolbarBtn,
      doc: document,
    };

    expect(shouldForwardFallbackRemoteDesktopShortcut(
      { key: 'r', code: 'KeyR', metaKey: true, ctrlKey: false, altKey: false, target: toolbarBtn },
      opts,
    )).toBe(true);
    expect(shouldForwardFallbackRemoteDesktopShortcut(
      { key: 'r', code: 'KeyR', metaKey: false, ctrlKey: true, altKey: false, target: document.body },
      opts,
    )).toBe(true);
    expect(shouldForwardFallbackRemoteDesktopShortcut(
      { key: ',', code: 'Comma', metaKey: true, ctrlKey: false, altKey: false, target: toolbarBtn },
      opts,
    )).toBe(true);
    expect(shouldForwardFallbackRemoteDesktopShortcut(
      { key: 'F5', code: 'F5', metaKey: false, ctrlKey: false, altKey: false, target: toolbarBtn },
      opts,
    )).toBe(true);

    // Bare accessibility keys on toolbar buttons stay untouched.
    for (const key of ['Enter', ' ', 'ArrowDown', 'Tab', 'Escape']) {
      expect(shouldForwardFallbackRemoteDesktopShortcut(
        { key, code: key, metaKey: false, ctrlKey: false, altKey: false, target: toolbarBtn },
        opts,
      )).toBe(false);
    }

    // Bare modifier press does not trigger fallback forwarding.
    expect(shouldForwardFallbackRemoteDesktopShortcut(
      { key: 'Meta', code: 'MetaLeft', metaKey: true, ctrlKey: false, altKey: false, target: toolbarBtn },
      opts,
    )).toBe(false);

    // Stage-originated events are handled directly by stage onKeyDown (no double-send).
    expect(shouldForwardFallbackRemoteDesktopShortcut(
      { key: 'r', code: 'KeyR', metaKey: true, ctrlKey: false, altKey: false, target: stage },
      opts,
    )).toBe(false);

    // IME composition is never intercepted.
    expect(shouldForwardFallbackRemoteDesktopShortcut(
      { key: 'r', code: 'KeyR', metaKey: true, ctrlKey: false, altKey: false, isComposing: true, target: toolbarBtn },
      opts,
    )).toBe(false);

    // Already-claimed events (e.g. standalone tabPrev/tabNext) are ignored.
    expect(shouldForwardFallbackRemoteDesktopShortcut(
      { key: 'Tab', code: 'Tab', metaKey: false, ctrlKey: true, altKey: false, defaultPrevented: true, target: toolbarBtn },
      opts,
    )).toBe(false);

    // When inputEnabled is false (connecting / switching display / view-only),
    // protected chords on stage and RD IME MUST still be claimed to suppress local reload.
    const rdIme = document.createElement('textarea');
    rdIme.setAttribute('data-remote-desktop-ime-input', 'true');
    panel.appendChild(rdIme);
    expect(shouldForwardFallbackRemoteDesktopShortcut(
      { key: 'r', code: 'KeyR', metaKey: false, ctrlKey: true, altKey: false, target: stage },
      { ...opts, inputEnabled: false, activeElement: stage, imeEl: rdIme },
    )).toBe(true);
    expect(shouldForwardFallbackRemoteDesktopShortcut(
      { key: 'r', code: 'KeyR', metaKey: false, ctrlKey: true, altKey: false, target: rdIme },
      { ...opts, inputEnabled: false, activeElement: rdIme, imeEl: rdIme },
    )).toBe(true);
  });

  it('recognizes marked RD IME textarea as remote surface without explicit imeEl ref', () => {
    const panel = document.createElement('div');
    panel.className = 'remote-desktop-panel';
    const ime = document.createElement('textarea');
    ime.className = 'remote-desktop-external-ime-input';
    ime.setAttribute('data-remote-desktop-ime-input', 'true');
    panel.appendChild(ime);
    document.body.appendChild(panel);

    const localTa = document.createElement('textarea');
    document.body.appendChild(localTa);

    expect(isRemoteDesktopImeInputElement(ime)).toBe(true);
    expect(isRemoteDesktopControlSurfaceElement(ime)).toBe(true);
    expect(isRemoteDesktopImeInputElement(localTa)).toBe(false);
    expect(isRemoteDesktopControlSurfaceElement(localTa)).toBe(false);
  });

  it('resolves ordered fallback modifier keys for Windows/Linux/macOS target mappings', () => {
    expect(resolveFallbackChordModifiers(
      { ctrlKey: true, altKey: true, shiftKey: true, metaKey: false },
      { appleController: false, targetPlatform: 'windows' },
    )).toEqual([
      { code: 'ControlLeft', key: 'Control' },
      { code: 'AltLeft', key: 'Alt' },
      { code: 'ShiftLeft', key: 'Shift' },
    ]);
    expect(resolveFallbackChordModifiers(
      { ctrlKey: true, altKey: false, shiftKey: true, metaKey: false },
      { appleController: false, targetPlatform: 'macos' },
    )).toEqual([
      { code: 'MetaLeft', key: 'Meta' },
      { code: 'ShiftLeft', key: 'Shift' },
    ]);
    expect(resolveFallbackChordModifiers(
      { ctrlKey: false, altKey: false, shiftKey: true, metaKey: true },
      { appleController: true, targetPlatform: 'windows' },
    )).toEqual([
      { code: 'ShiftLeft', key: 'Shift' },
    ]);
  });

  it('hands off capture between tabs inside createRemoteDesktopCaptureController without emitting false', () => {
    const controller = createRemoteDesktopCaptureController();
    const panelA = document.createElement('div');
    panelA.className = 'remote-desktop-panel';
    const panelB = document.createElement('div');
    panelB.className = 'remote-desktop-panel';
    document.body.append(panelA, panelB);

    let activeTab: 'A' | 'B' = 'A';
    const unregA = controller.registerPanel('A', () => ({
      isSurfaceVisible: activeTab === 'A',
      mobileTextOpen: false,
      panelEl: panelA,
      activeElement: document.body,
      doc: document,
    }));
    const unregB = controller.registerPanel('B', () => ({
      isSurfaceVisible: activeTab === 'B',
      mobileTextOpen: false,
      panelEl: panelB,
      activeElement: document.body,
      doc: document,
    }));

    controller.setActiveHost('A', false);
    expect(setRemoteDesktopCapture.mock.calls).toEqual([[true]]);

    // Atomic tab switch A -> B must emit zero `false` calls.
    activeTab = 'B';
    controller.setActiveHost('B', false);
    expect(setRemoteDesktopCapture.mock.calls).toEqual([[true]]);

    // Switching to minimized releases capture synchronously.
    controller.setActiveHost('B', true);
    expect(setRemoteDesktopCapture.mock.calls).toEqual([[true], [false]]);

    unregA();
    unregB();
    controller.dispose();
  });

  it('persists window blur across tab switch and panel remount until real focus returns', () => {
    const controller = createRemoteDesktopCaptureController();
    const panelA = document.createElement('div');
    panelA.className = 'remote-desktop-panel';
    const panelB = document.createElement('div');
    panelB.className = 'remote-desktop-panel';
    document.body.append(panelA, panelB);

    let activeTab: 'A' | 'B' = 'A';
    const unregA = controller.registerPanel('A', () => ({
      isSurfaceVisible: activeTab === 'A',
      mobileTextOpen: false,
      panelEl: panelA,
      activeElement: document.body,
      doc: document,
    }));
    const unregB = controller.registerPanel('B', () => ({
      isSurfaceVisible: activeTab === 'B',
      mobileTextOpen: false,
      panelEl: panelB,
      activeElement: document.body,
      doc: document,
    }));

    controller.setActiveHost('A', false);
    expect(setRemoteDesktopCapture.mock.calls).toEqual([[true]]);

    // Real window blur releases capture and persists blurred state.
    controller.sync(true);
    expect(controller.isWindowBlurred()).toBe(true);
    expect(setRemoteDesktopCapture.mock.calls).toEqual([[true], [false]]);

    // Switching tabs or remounting panel while blurred MUST stay false.
    activeTab = 'B';
    controller.setActiveHost('B', false);
    unregB();
    const unregB2 = controller.registerPanel('B', () => ({
      isSurfaceVisible: true,
      mobileTextOpen: false,
      panelEl: panelB,
      activeElement: document.body,
      doc: document,
    }));
    expect(setRemoteDesktopCapture.mock.calls).toEqual([[true], [false]]);

    // Only real window focus clears blur and re-acquires capture once.
    controller.sync(false);
    expect(controller.isWindowBlurred()).toBe(false);
    expect(setRemoteDesktopCapture.mock.calls).toEqual([[true], [false], [true]]);

    unregA();
    unregB2();
    controller.dispose();
  });

  it('reconciles fallback synthetic modifiers with remote modifier state across overlapping chords', () => {
    const tracker = createFallbackShortcutTracker();
    const sentDown: string[] = [];

    const firstPressed = tracker.pressMissingModifiers(
      [{ code: 'ControlLeft', key: 'Control' }],
      (mod) => { sentDown.push(mod.code); return true; },
    );
    expect(firstPressed).toEqual([{ code: 'ControlLeft', key: 'Control' }]);
    tracker.recordForwarded('KeyR', {
      mappedCode: 'KeyR',
      mappedKey: 'r',
      modifiers: { control: true, alt: false },
      neededModCodes: ['ControlLeft'],
    });

    // Simulate reconcileModifiers releasing ControlLeft when F5 arrives with ctrlKey=false.
    tracker.reconcileModifiers({ control: false, alt: false, shift: false, meta: false });
    expect(tracker.hasModifier('ControlLeft')).toBe(false);

    // Next overlapping Ctrl+Q MUST re-press ControlLeft.
    const secondPressed = tracker.pressMissingModifiers(
      [{ code: 'ControlLeft', key: 'Control' }],
      (mod) => { sentDown.push(mod.code); return true; },
    );
    expect(secondPressed).toEqual([{ code: 'ControlLeft', key: 'Control' }]);
    expect(sentDown).toEqual(['ControlLeft', 'ControlLeft']);

    tracker.recordForwarded('KeyQ', {
      mappedCode: 'KeyQ',
      mappedKey: 'q',
      modifiers: { control: true, alt: false },
      neededModCodes: ['ControlLeft'],
    });

    // Releasing KeyR while KeyQ still needs ControlLeft must keep ControlLeft held.
    const rUp = tracker.consumeKeyUp('KeyR');
    expect(rUp?.modsToRelease).toEqual([]);
    // Releasing KeyQ finally returns ControlLeft to release after KeyQ up.
    const qUp = tracker.consumeKeyUp('KeyQ');
    expect(qUp?.modsToRelease).toEqual([{ code: 'ControlLeft', key: 'Control' }]);
  });
});
