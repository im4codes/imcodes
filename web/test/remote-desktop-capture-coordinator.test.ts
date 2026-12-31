/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireRemoteDesktopCapture,
  isRemoteDesktopCaptureActive,
  releaseRemoteDesktopCapture,
  resetRemoteDesktopCaptureForTests,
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
  });
});
