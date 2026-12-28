/** @vitest-environment jsdom */
import { act, cleanup, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { openRemoteDesktopReference } from '../src/remote-desktop-open.js';
import {
  createRemoteDesktopWorkspaceState,
  openRemoteDesktopWorkspaceHost,
} from '../src/remote-desktop-workspace-state.js';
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

function makeMachine(overrides: Partial<MachineListItem> = {}): MachineListItem {
  return {
    serverId: 'srv-host-1',
    nodeId: '1234567890',
    refName: 'host-one',
    displayName: 'Host One',
    os: 'win',
    online: true,
    execEnabled: true,
    accessRole: 'owner',
    capabilities: FULL_CAPS,
    ...overrides,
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
        id: 'win-display:1',
        label: '\\\\.\\DISPLAY1',
        primary: true,
        available: true,
        width: 1920,
        height: 1080,
        dpiScale: 1,
        rotation: 0,
      },
      {
        id: 'ext_secondary',
        label: 'Secondary Monitor',
        primary: false,
        available: true,
        width: 1280,
        height: 720,
        dpiScale: 1,
        rotation: 0,
      },
    ],
    selectedDisplayId: 'win-display:1',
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

afterEach(() => {
  cleanup();
});

describe('openRemoteDesktopReference preferred display forwarding', () => {
  it('forwards displayId for already-open workspace, machine inventory, daemon, and alias targets', async () => {
    const machine = makeMachine();
    const openRemoteDesktop = vi.fn();
    const openRemoteDesktopById = vi.fn();

    // 1. Already-open workspace host.
    const workspace = openRemoteDesktopWorkspaceHost(createRemoteDesktopWorkspaceState(), machine);
    const wsResult = await openRemoteDesktopReference('1234567890', {
      workspace,
      machines: [],
      openRemoteDesktop,
      openRemoteDesktopById,
    }, { displayId: 'ext_secondary' });
    expect(wsResult).toBe('workspace');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(machine, { preferredDisplayId: 'ext_secondary' });

    // 2. Machine inventory match.
    const machineResult = await openRemoteDesktopReference('1234567890', {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [machine],
      openRemoteDesktop,
      openRemoteDesktopById,
    }, { displayId: 'ext_secondary' });
    expect(machineResult).toBe('machine');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(machine, { preferredDisplayId: 'ext_secondary' });

    // 3. Daemon server match.
    const daemonResult = await openRemoteDesktopReference('srv-daemon-1', {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [],
      servers: [{ id: 'srv-daemon-1', name: 'Daemon Host', status: 'online' }],
      openRemoteDesktop,
      openRemoteDesktopById,
    }, { displayId: 'ext_secondary' });
    expect(daemonResult).toBe('daemon');
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(
      expect.objectContaining({ serverId: 'srv-daemon-1' }),
      { preferredDisplayId: 'ext_secondary' },
    );

    // 4. Omitting displayId keeps original single-arg call shape.
    await openRemoteDesktopReference('1234567890', {
      workspace: createRemoteDesktopWorkspaceState(),
      machines: [machine],
      openRemoteDesktop,
      openRemoteDesktopById,
    });
    expect(openRemoteDesktop).toHaveBeenLastCalledWith(machine);
  });
});

describe('RemoteDesktopPanel one-shot preferredDisplayRequest', () => {
  function createFakeManager(initialSnapshot: RemoteDesktopSnapshot, selectDisplayImpl = () => true) {
    let listener: ((snap: RemoteDesktopSnapshot) => void) | null = null;
    let currentSnapshot = initialSnapshot;
    const selectDisplay = vi.fn(selectDisplayImpl);
    const connection = {
      current: () => currentSnapshot,
      subscribe: vi.fn((_owner: object, onSnap: (snap: RemoteDesktopSnapshot) => void) => {
        listener = onSnap;
        onSnap(currentSnapshot);
        return () => {
          if (listener === onSnap) listener = null;
        };
      }),
      start: vi.fn(async () => {}),
      stop: vi.fn(),
      retry: vi.fn(),
      setMode: vi.fn(),
      setQualityPreference: vi.fn(),
      setClipboardSync: vi.fn(),
      setAudioEnabled: vi.fn(),
      selectDisplay,
      pointerMove: vi.fn(),
      pointerButton: vi.fn(() => false),
      pointerClick: vi.fn(() => false),
      wheel: vi.fn(),
      keyboard: vi.fn(),
      releaseAll: vi.fn(),
      releasePointerButtons: vi.fn(),
      reconcileModifiers: vi.fn(),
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
      selectDisplay,
      emit: (snap: RemoteDesktopSnapshot) => {
        currentSnapshot = snap;
        listener?.(snap);
      },
    };
  }

  it('waits until target display is available, switches once per token, preserves manual switch, and allows new token', () => {
    const machine = makeMachine();
    const unavailableSnapshot = makeSnapshot({
      displays: [
        {
          id: 'win-display:1',
          label: '\\\\.\\DISPLAY1',
          primary: true,
          available: true,
          width: 1920,
          height: 1080,
          dpiScale: 1,
          rotation: 0,
        },
      ],
    });
    const fake = createFakeManager(unavailableSnapshot);

    const view = render(
      <RemoteDesktopPanel
        machine={machine}
        connectionManager={fake.manager}
        embedded
        active
        visible
        inputActive
        preferredDisplayRequest={{ displayId: 'ext_secondary', token: 1 }}
        onClose={() => {}}
      />,
    );

    expect(fake.selectDisplay).not.toHaveBeenCalled();

    // Target display arrives -> auto-switches ONCE.
    act(() => {
      fake.emit(makeSnapshot({ selectedDisplayId: 'win-display:1' }));
    });
    expect(fake.selectDisplay).toHaveBeenCalledTimes(1);
    expect(fake.selectDisplay).toHaveBeenCalledWith('ext_secondary');

    // Subsequent topology update or manual switch back to Display 1 does NOT re-trigger token 1.
    act(() => {
      fake.emit(makeSnapshot({ selectedDisplayId: 'win-display:1' }));
    });
    expect(fake.selectDisplay).toHaveBeenCalledTimes(1);

    // Explicit second click (higher token) switches again on the already-open host tab.
    view.rerender(
      <RemoteDesktopPanel
        machine={machine}
        connectionManager={fake.manager}
        embedded
        active
        visible
        inputActive
        preferredDisplayRequest={{ displayId: 'ext_secondary', token: 2 }}
        onClose={() => {}}
      />,
    );
    expect(fake.selectDisplay).toHaveBeenCalledTimes(2);
    expect(fake.selectDisplay).toHaveBeenLastCalledWith('ext_secondary');
  });

  it('does not loop when selectDisplay is rejected while inputEnabled is true', () => {
    const machine = makeMachine();
    const fake = createFakeManager(makeSnapshot({ inputEnabled: true }), () => false);

    render(
      <RemoteDesktopPanel
        machine={machine}
        connectionManager={fake.manager}
        embedded
        active
        visible
        inputActive
        preferredDisplayRequest={{ displayId: 'ext_secondary', token: 10 }}
        onClose={() => {}}
      />,
    );
    expect(fake.selectDisplay).toHaveBeenCalledTimes(1);

    act(() => {
      fake.emit(makeSnapshot({ inputEnabled: true }));
    });
    expect(fake.selectDisplay).toHaveBeenCalledTimes(1);
  });

  it('retries once inputEnabled becomes true if initial call returned false before ready', () => {
    const machine = makeMachine();
    let allow = false;
    const fake = createFakeManager(
      makeSnapshot({ inputEnabled: false }),
      () => allow,
    );

    render(
      <RemoteDesktopPanel
        machine={machine}
        connectionManager={fake.manager}
        embedded
        active
        visible
        inputActive
        preferredDisplayRequest={{ displayId: 'ext_secondary', token: 20 }}
        onClose={() => {}}
      />,
    );
    expect(fake.selectDisplay).toHaveBeenCalledTimes(1);

    allow = true;
    act(() => {
      fake.emit(makeSnapshot({ inputEnabled: true }));
    });
    expect(fake.selectDisplay).toHaveBeenCalledTimes(2);

    // After ready + dispatched, further topology refreshes stay quiet.
    act(() => {
      fake.emit(makeSnapshot({ inputEnabled: true }));
    });
    expect(fake.selectDisplay).toHaveBeenCalledTimes(2);
  });
});
