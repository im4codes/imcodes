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
import { resetRemoteDesktopCaptureForTests } from '../src/remote-desktop-capture-coordinator.js';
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
});
