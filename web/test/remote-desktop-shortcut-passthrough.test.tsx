/** @vitest-environment jsdom */
import { act, cleanup, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_INPUT_CAPABILITY, REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY } from '@shared/remote-desktop-access.js';
import { REMOTE_DESKTOP_STATE } from '@shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
} from '@shared/remote-desktop-platform.js';
import type { MachineListItem } from '../src/api/machines.js';
import type { RemoteDesktopSnapshot } from '../src/remote-desktop-client.js';
import type { RemoteDesktopConnectionManager } from '../src/remote-desktop-connection-manager.js';
import {
  createRemoteDesktopCaptureController,
  registerStandaloneTabShortcutMatcher,
  resetRemoteDesktopCaptureForTests,
} from '../src/remote-desktop-capture-coordinator.js';
import {
  canHandleOpenSettingsShortcut,
  canHandleStandaloneRemoteDesktopTabShortcut,
} from '../src/keyboard-shortcuts.js';
import { RemoteDesktopPanel } from '../src/components/RemoteDesktopPanel.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => values
      ? `${key}:${Object.values(values).join(':')}`
      : key,
  }),
}));

const FULL_CAPS = [
  REMOTE_DESKTOP_SESSION_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
  REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
  REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
  REMOTE_DESKTOP_INPUT_CAPABILITY,
];

function makeMachine(): MachineListItem {
  return {
    serverId: 'srv-host-1',
    nodeId: '1234567890',
    refName: 'host-one',
    displayName: 'Host One',
    os: 'mac',
    online: true,
    execEnabled: true,
    accessRole: 'owner',
    capabilities: FULL_CAPS,
  };
}

function makeSnapshot(overrides: Partial<RemoteDesktopSnapshot> = {}): RemoteDesktopSnapshot {
  return {
    state: REMOTE_DESKTOP_STATE.DIRECT,
    mode: 'control',
    inputEnabled: true,
    inputBlocked: false,
    mediaStarted: true,
    displays: [
      {
        id: 'disp-1',
        label: 'Main',
        primary: true,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1,
        rotation: 0,
      },
    ],
    selectedDisplayId: 'disp-1',
    error: null,
    detail: null,
    peerConnected: true,
    firstFramePresented: true,
    reconnectCount: 0,
    viewerCount: 1,
    controllerCount: 1,
    signInScreen: false,
    unlockAvailable: false,
    autoUnlockSucceeded: false,
    atomicButtonClick: false,
    qualityPreference: 'auto',
    qualityUltra: false,
    qualityFpsUncapped: false,
    clipboardAvailable: false,
    audioAvailable: false,
    heldInput: null,
    encoder: null,
    quality: null,
    ...overrides,
  } as RemoteDesktopSnapshot;
}

function createFakeManager(initialSnapshot: RemoteDesktopSnapshot) {
  let listener: ((snap: RemoteDesktopSnapshot) => void) | null = null;
  let currentSnapshot = initialSnapshot;
  const key = vi.fn(() => true);
  const pasteText = vi.fn(() => true);
  const connection = {
    current: () => currentSnapshot,
    subscribe: vi.fn((_owner: object, onSnap: (snap: RemoteDesktopSnapshot) => void) => {
      listener = onSnap;
      onSnap(currentSnapshot);
      return () => {
        if (listener === onSnap) listener = null;
      };
    }),
    start: vi.fn(),
    stop: vi.fn(),
    selectDisplay: vi.fn(() => true),
    pointerMove: vi.fn(),
    pointerButton: vi.fn(() => false),
    pointerClick: vi.fn(() => false),
    wheel: vi.fn(),
    key,
    pasteText,
    keyboard: vi.fn(),
    releaseAll: vi.fn(),
    releasePointerButtons: vi.fn(),
    reconcileModifiers: vi.fn(),
    noteMetaChordKey: vi.fn(),
    setDisplayMode: vi.fn(),
    setDisplayScale: vi.fn(),
    setClipboard: vi.fn(),
    requestRemoteClipboard: vi.fn(async () => null),
    requestUnlock: vi.fn(() => false),
    acknowledgePresentedFrame: vi.fn(() => false),
    noteFirstFramePresented: vi.fn(() => false),
    getStream: () => null,
    getAudioStream: () => null,
  };
  const manager = {
    presentation: vi.fn(() => connection),
    releaseInput: vi.fn(),
  } as unknown as RemoteDesktopConnectionManager;
  return {
    manager,
    key,
    pasteText,
    emit: (snap: RemoteDesktopSnapshot) => {
      currentSnapshot = snap;
      listener?.(snap);
    },
  };
}

describe('RemoteDesktopPanel shortcut passthrough integration', () => {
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
    cleanup();
    resetRemoteDesktopCaptureForTests();
    delete (window as unknown as Record<string, unknown>).__IMCODES_PC_APP__;
    document.body.innerHTML = '';
  });

  it('acquires capture on visible open (even while connecting), forwards Cmd+R with preventDefault without double-send, and releases on minimize/unmount/external focus', () => {
    const machine = makeMachine();
    const fake = createFakeManager(makeSnapshot({
      state: REMOTE_DESKTOP_STATE.CONNECTING,
      inputEnabled: false,
    }));

    const view = render(
      <RemoteDesktopPanel
        machine={machine}
        connectionManager={fake.manager}
        embedded
        active
        visible
        inputActive
        onClose={() => {}}
      />,
    );

    // Connecting (inputEnabled: false): capture MUST already be active and Cmd+R prevented without sending to non-ready client.
    expect(setRemoteDesktopCapture).toHaveBeenCalledWith(true);
    const connectingReload = new KeyboardEvent('keydown', {
      key: 'r',
      code: 'KeyR',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(connectingReload);
    expect(connectingReload.defaultPrevented).toBe(true);
    expect(fake.key).not.toHaveBeenCalled();

    // Ready (inputEnabled: true): Cmd+R pressed on body forwards keydown + matching keyup ONCE.
    act(() => {
      fake.emit(makeSnapshot({ state: REMOTE_DESKTOP_STATE.DIRECT, inputEnabled: true }));
    });
    const down = new KeyboardEvent('keydown', {
      key: 'r',
      code: 'KeyR',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    const keyRDownCalls = fake.key.mock.calls.filter((c) => c[0] === 'KeyR' && c[2] === true);
    expect(keyRDownCalls.length).toBe(1);

    const up = new KeyboardEvent('keyup', {
      key: 'r',
      code: 'KeyR',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(up);
    const keyRUpCalls = fake.key.mock.calls.filter((c) => c[0] === 'KeyR' && c[2] === false);
    expect(keyRUpCalls.length).toBe(1);

    // Clicking external composer releases capture.
    const composer = document.createElement('div');
    composer.className = 'controls-input';
    composer.contentEditable = 'true';
    composer.tabIndex = 0;
    document.body.appendChild(composer);
    composer.focus();
    expect(document.activeElement).toBe(composer);
    expect(setRemoteDesktopCapture).toHaveBeenLastCalledWith(false);
    composer.blur();
    composer.remove();

    // Refocusing body re-acquires capture; minimizing (visible=false) releases it.
    document.body.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(setRemoteDesktopCapture).toHaveBeenLastCalledWith(true);

    view.rerender(
      <RemoteDesktopPanel
        machine={machine}
        connectionManager={fake.manager}
        embedded
        active
        visible={false}
        inputActive={false}
        onClose={() => {}}
      />,
    );
    expect(setRemoteDesktopCapture).toHaveBeenLastCalledWith(false);

    view.unmount();
  });

  it('does not emit false during CONNECTING -> DIRECT auto-focus or workspace multi-tab switch', () => {
    const controller = createRemoteDesktopCaptureController();
    const machineA = makeMachine();
    const machineB = { ...makeMachine(), serverId: 'srv-host-2', nodeId: '9876543210', displayName: 'Host Two' };
    const fakeA = createFakeManager(makeSnapshot({
      state: REMOTE_DESKTOP_STATE.CONNECTING,
      inputEnabled: false,
    }));
    const fakeB = createFakeManager(makeSnapshot({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: true,
    }));

    const renderWorkspace = (active: 'A' | 'B') => (
      <div class="remote-desktop-workspace">
        <RemoteDesktopPanel
          machine={machineA}
          connectionManager={fakeA.manager}
          embedded
          active={active === 'A'}
          visible={active === 'A'}
          inputActive={active === 'A'}
          captureController={controller}
          onClose={() => {}}
        />
        <RemoteDesktopPanel
          machine={machineB}
          connectionManager={fakeB.manager}
          embedded
          active={active === 'B'}
          visible={active === 'B'}
          inputActive={active === 'B'}
          captureController={controller}
          onClose={() => {}}
        />
      </div>
    );

    const view = render(renderWorkspace('A'));
    controller.setActiveHost('srv-host-1:1234567890', false);
    expect(setRemoteDesktopCapture.mock.calls).toEqual([[true]]);

    // Transition A from CONNECTING -> DIRECT (auto-focus changes stageFocused).
    act(() => {
      fakeA.emit(makeSnapshot({ state: REMOTE_DESKTOP_STATE.DIRECT, inputEnabled: true }));
    });
    expect(setRemoteDesktopCapture.mock.calls).toEqual([[true]]);

    // Switch A -> B: zero transient `false` IPC calls.
    view.rerender(renderWorkspace('B'));
    controller.setActiveHost('srv-host-2:9876543210', false);
    expect(setRemoteDesktopCapture.mock.calls).toEqual([[true]]);

    controller.dispose();
    view.unmount();
    expect(setRemoteDesktopCapture).toHaveBeenLastCalledWith(false);
  });

  it('sends ordered Ctrl+Shift+R modifier transitions from toolbar and releases cleanly when focus leaves', () => {
    const machine = {
      ...makeMachine(),
      os: 'windows',
      capabilities: [
        REMOTE_DESKTOP_SESSION_CAPABILITY,
        REMOTE_DESKTOP_PLATFORM_CAPABILITY.WINDOWS,
        REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
        REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
        REMOTE_DESKTOP_INPUT_CAPABILITY,
      ],
    };
    const fake = createFakeManager(makeSnapshot({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: true,
    }));
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
    try {
      const view = render(
        <RemoteDesktopPanel
          machine={machine}
          connectionManager={fake.manager}
          embedded
          active
          visible
          inputActive
          onClose={() => {}}
        />,
      );
      const toolbarBtn = view.container.querySelector('button') as HTMLButtonElement;
      expect(toolbarBtn).toBeTruthy();
      toolbarBtn.focus();

      // Physical Ctrl modifier down is filtered on toolbar, then Ctrl+Shift+R arrives.
      const down = new KeyboardEvent('keydown', {
        key: 'R',
        code: 'KeyR',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      toolbarBtn.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
      expect(fake.key.mock.calls.map(([code, , isDown]) => [code, isDown])).toEqual([
        ['ControlLeft', true],
        ['ShiftLeft', true],
        ['KeyR', true],
      ]);

      // Normal keyup on toolbar MUST release primary KeyR BEFORE ShiftLeft and ControlLeft.
      const normalUp = new KeyboardEvent('keyup', {
        key: 'R',
        code: 'KeyR',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      toolbarBtn.dispatchEvent(normalUp);
      expect(normalUp.defaultPrevented).toBe(true);
      expect(fake.key.mock.calls.map(([code, , isDown]) => [code, isDown])).toEqual([
        ['ControlLeft', true],
        ['ShiftLeft', true],
        ['KeyR', true],
        ['KeyR', false],
        ['ShiftLeft', false],
        ['ControlLeft', false],
      ]);

      // Second Ctrl+Shift+R followed by focusing external composer releases KeyR, ShiftLeft, ControlLeft.
      fake.key.mockClear();
      toolbarBtn.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'R',
        code: 'KeyR',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }));
      const composer = document.createElement('div');
      composer.className = 'controls-input';
      composer.contentEditable = 'true';
      composer.tabIndex = 0;
      document.body.appendChild(composer);
      composer.focus();
      expect(fake.key.mock.calls.map(([code, , isDown]) => [code, isDown])).toEqual([
        ['ControlLeft', true],
        ['ShiftLeft', true],
        ['KeyR', true],
        ['KeyR', false],
        ['ShiftLeft', false],
        ['ControlLeft', false],
      ]);

      // Subsequent physical keyup on composer is NOT hijacked and does NOT double-release.
      const callsBefore = fake.key.mock.calls.length;
      const up = new KeyboardEvent('keyup', {
        key: 'R',
        code: 'KeyR',
        bubbles: true,
        cancelable: true,
      });
      composer.dispatchEvent(up);
      expect(up.defaultPrevented).toBe(false);
      expect(fake.key.mock.calls.length).toBe(callsBefore);

      composer.remove();
      view.unmount();
    } finally {
      if (originalPlatform) Object.defineProperty(navigator, 'platform', originalPlatform);
    }
  });

  it('prevents reload chords on a focused canvas while switching displays or reconnecting without sending remote input', () => {
    const machine = makeMachine();
    const fake = createFakeManager(makeSnapshot({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: true,
    }));
    const view = render(
      <RemoteDesktopPanel
        machine={machine}
        connectionManager={fake.manager}
        embedded
        active
        visible
        inputActive
        onClose={() => {}}
      />,
    );
    const stage = view.container.querySelector('.remote-desktop-stage') as HTMLDivElement;
    stage.focus();
    expect(document.activeElement).toBe(stage);

    for (const state of [REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY, REMOTE_DESKTOP_STATE.RECONNECTING]) {
      act(() => {
        fake.emit(makeSnapshot({ state, inputEnabled: false }));
      });
      for (const init of [
        { key: 'r', code: 'KeyR', metaKey: true },
        { key: 'r', code: 'KeyR', ctrlKey: true },
        { key: 'F5', code: 'F5' },
      ]) {
        const ev = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
        stage.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(true);
      }
      expect(fake.key).not.toHaveBeenCalled();
    }

    view.unmount();
  });

  it('preserves Apple Web native paste on toolbar without cancelling keydown and routes paste payload to remote', () => {
    const machine = makeMachine();
    const fake = createFakeManager(makeSnapshot({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: true,
    }));
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    // Non-Electron web browser: native paste must remain un-prevented on Cmd+V.
    delete (window as unknown as Record<string, unknown>).__IMCODES_PC_APP__;
    try {
      const view = render(
        <RemoteDesktopPanel
          machine={machine}
          connectionManager={fake.manager}
          embedded
          active
          visible
          inputActive
          onClose={() => {}}
        />,
      );
      const toolbarBtn = view.container.querySelector('button') as HTMLButtonElement;
      toolbarBtn.focus();

      const keyDown = new KeyboardEvent('keydown', {
        key: 'v',
        code: 'KeyV',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      toolbarBtn.dispatchEvent(keyDown);
      expect(keyDown.defaultPrevented).toBe(false);
      expect(fake.key).not.toHaveBeenCalled();

      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: { getData: (type: string) => (type === 'text/plain' ? 'hello-remote' : '') },
      });
      toolbarBtn.dispatchEvent(pasteEvent);
      expect(pasteEvent.defaultPrevented).toBe(true);
      expect(fake.pasteText).toHaveBeenCalledWith('hello-remote');

      view.unmount();
    } finally {
      if (originalPlatform) Object.defineProperty(navigator, 'platform', originalPlatform);
    }
  });

  it('blocks local Cmd+, on RD IME textarea and defers cleanly to standalone multi-tab shortcuts', () => {
    const machine = makeMachine();
    const fake = createFakeManager(makeSnapshot({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: true,
    }));
    const view = render(
      <RemoteDesktopPanel
        machine={machine}
        connectionManager={fake.manager}
        embedded
        active
        visible
        inputActive
        onClose={() => {}}
      />,
    );

    const panel = view.container.querySelector('.remote-desktop-panel') as HTMLDivElement;
    const rdIme = document.createElement('textarea');
    rdIme.className = 'remote-desktop-external-ime-input';
    rdIme.setAttribute('data-remote-desktop-ime-input', 'true');
    panel.appendChild(rdIme);
    rdIme.focus();

    expect(canHandleOpenSettingsShortcut(rdIme, rdIme)).toBe(false);
    expect(canHandleStandaloneRemoteDesktopTabShortcut(rdIme, rdIme)).toBe(true);

    const unregister = registerStandaloneTabShortcutMatcher(
      (ev) => ev.altKey && ev.code === 'KeyL',
    );
    const tabSwitchEvent = new KeyboardEvent('keydown', {
      key: 'l',
      code: 'KeyL',
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(tabSwitchEvent);
    expect(tabSwitchEvent.defaultPrevented).toBe(false);
    expect(fake.key).not.toHaveBeenCalled();

    unregister();
    rdIme.remove();
    view.unmount();
  });

  it('keeps capture false when switching tabs or remounting while window is blurred, and re-presses Ctrl across overlapping toolbar chords', () => {
    const controller = createRemoteDesktopCaptureController();
    const winMachine = {
      ...makeMachine(),
      os: 'windows',
      capabilities: [
        REMOTE_DESKTOP_SESSION_CAPABILITY,
        REMOTE_DESKTOP_PLATFORM_CAPABILITY.WINDOWS,
        REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
        REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
        REMOTE_DESKTOP_INPUT_CAPABILITY,
      ],
    };
    const machineB = {
      ...winMachine,
      serverId: 'srv-host-2',
      nodeId: '9876543210',
      displayName: 'Host Two',
    };
    const fakeA = createFakeManager(makeSnapshot({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: true,
    }));
    const fakeB = createFakeManager(makeSnapshot({
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: true,
    }));

    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
    try {
      const renderWorkspace = (active: 'A' | 'B') => (
        <div class="remote-desktop-workspace">
          <RemoteDesktopPanel
            machine={winMachine}
            connectionManager={fakeA.manager}
            embedded
            active={active === 'A'}
            visible={active === 'A'}
            inputActive={active === 'A'}
            captureController={controller}
            onClose={() => {}}
          />
          <RemoteDesktopPanel
            machine={machineB}
            connectionManager={fakeB.manager}
            embedded
            active={active === 'B'}
            visible={active === 'B'}
            inputActive={active === 'B'}
            captureController={controller}
            onClose={() => {}}
          />
        </div>
      );

      const view = render(renderWorkspace('A'));
      controller.setActiveHost('srv-host-1:1234567890', false);
      expect(setRemoteDesktopCapture.mock.calls).toEqual([[true]]);

      // Blur window -> switch A -> B without window focus -> capture MUST stay false.
      window.dispatchEvent(new Event('blur'));
      expect(setRemoteDesktopCapture.mock.calls).toEqual([[true], [false]]);

      view.rerender(renderWorkspace('B'));
      controller.setActiveHost('srv-host-2:9876543210', false);
      expect(setRemoteDesktopCapture.mock.calls).toEqual([[true], [false]]);

      // Focus returns -> single true call.
      window.dispatchEvent(new Event('focus'));
      expect(setRemoteDesktopCapture.mock.calls).toEqual([[true], [false], [true]]);

      // Overlapping toolbar chords on B: Ctrl+R -> release Ctrl (keep R held) -> F5 -> Ctrl+Q.
      const panelB = view.container.querySelectorAll('.remote-desktop-panel')[1] as HTMLDivElement;
      const toolbarBtnB = panelB.querySelector('button') as HTMLButtonElement;
      toolbarBtnB.focus();

      toolbarBtnB.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'r',
        code: 'KeyR',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }));
      // F5 arrives with physical Ctrl already released.
      toolbarBtnB.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'F5',
        code: 'F5',
        ctrlKey: false,
        bubbles: true,
        cancelable: true,
      }));
      // Ctrl+Q arrives while R is still held -> MUST emit ControlLeft down before KeyQ down.
      toolbarBtnB.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'q',
        code: 'KeyQ',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }));

      expect(fakeB.key.mock.calls.map(([code, , isDown]) => [code, isDown])).toEqual([
        ['ControlLeft', true],
        ['KeyR', true],
        ['F5', true],
        ['ControlLeft', true],
        ['KeyQ', true],
      ]);

      controller.dispose();
      view.unmount();
    } finally {
      if (originalPlatform) Object.defineProperty(navigator, 'platform', originalPlatform);
    }
  });
});
