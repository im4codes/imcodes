/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KVM_CAPABILITY, KVM_TARGET_OS } from '@shared/kvm.js';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_STATE,
  REMOTE_DESKTOP_TERMINAL_REASON,
  validateRemoteDesktopDaemonMessage,
} from '@shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
} from '@shared/remote-desktop-platform.js';
import {
  REMOTE_DESKTOP_INPUT_CAPABILITY,
  REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
} from '@shared/remote-desktop-access.js';
import type { MachineListItem } from '../src/api/machines.js';
import type { RemoteDesktopSnapshot } from '../src/remote-desktop-client.js';

const { clientRegistry, kvmAtxRequestMock, kvmMsdRequestMock } = vi.hoisted(() => ({
  clientRegistry: {
    latestHooks: null as null | { onSnapshot(value: RemoteDesktopSnapshot): void },
    latestSnapshot: null as null | RemoteDesktopSnapshot,
    releaseAll: vi.fn(),
  },
  kvmAtxRequestMock: vi.fn(async (_serverId: string, _action: string) => ({
    ok: true,
    result: { enabled: true, wired: { power: true, reset: true }, leds: { power: false, hdd: false } },
  })),
  kvmMsdRequestMock: vi.fn(async (_serverId: string, _params: unknown) => ({
    ok: true,
    result: { enabled: true, connected: false, images: [] },
  })),
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    kvmAtxRequest: kvmAtxRequestMock,
    kvmMsdRequest: kvmMsdRequestMock,
  };
});

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown> | string) => {
      if (!opts) return key;
      if (typeof opts === 'string') return `${key}:${opts}`;
      if ('os' in opts) return `${key}:${String(opts.os)}`;
      if ('defaultValue' in opts && opts.defaultValue !== undefined) return String(opts.defaultValue);
      return key;
    },
  }),
}));

vi.mock('../src/remote-desktop-client.js', () => ({
  REMOTE_DESKTOP_CLIENT_ERROR: { WEBRTC_UNAVAILABLE: 'webrtc_unavailable' },
  RemoteDesktopClient: class {
    constructor(_serverId: string, hooks: { onSnapshot(value: RemoteDesktopSnapshot): void }) {
      clientRegistry.latestHooks = hooks;
      if (clientRegistry.latestSnapshot) {
        queueMicrotask(() => {
          if (clientRegistry.latestSnapshot) hooks.onSnapshot(clientRegistry.latestSnapshot);
        });
      }
    }
    current = () => clientRegistry.latestSnapshot ?? {
      state: REMOTE_DESKTOP_STATE.DIRECT,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      inputEnabled: true,
      displays: [],
      layoutRevision: 1,
      stream: null,
      reconnectCount: 0,
    };
    start = vi.fn(async () => undefined);
    stop = vi.fn();
    releaseAll = clientRegistry.releaseAll;
    reconcileModifiers = vi.fn();
    noteMetaChordKey = vi.fn();
    releasePointerButtons = vi.fn();
    acknowledgePresentedFrame = vi.fn(() => true);
    setMode = vi.fn(() => true);
    selectDisplay = vi.fn(() => true);
    setDisplayMode = vi.fn(() => true);
    setDisplayScale = vi.fn(() => true);
    requestUnlock = vi.fn(() => true);
    setQualityPreference = vi.fn(() => true);
    setClipboardSync = vi.fn(() => true);
    setAudioEnabled = vi.fn(() => true);
    requestRemoteClipboard = vi.fn(async () => '');
  },
}));

import { RemoteDesktopPanel } from '../src/components/RemoteDesktopPanel.js';

function makeSnapshot(overrides: Partial<RemoteDesktopSnapshot> = {}): RemoteDesktopSnapshot {
  return {
    state: REMOTE_DESKTOP_STATE.DIRECT,
    mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    inputEpoch: 1,
    inputEnabled: true,
    route: 'direct',
    displays: [{
      id: 'd1',
      label: 'Display 1',
      primary: true,
      available: true,
      width: 1280,
      height: 720,
      dpiScale: 1,
      rotation: 0,
    }],
    selectedDisplayId: 'd1',
    layoutRevision: 1,
    stream: null,
    reconnectCount: 0,
    ...overrides,
  };
}

function makeKvmWebRtcMachine(serverId: string): MachineListItem {
  return {
    serverId,
    nodeId: serverId,
    displayName: `KVM ${serverId}`,
    status: 'online',
    os: 'linux',
    capabilities: [
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.KVM,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      REMOTE_DESKTOP_INPUT_CAPABILITY,
      KVM_CAPABILITY.AIKVM,
      KVM_CAPABILITY.VIDEO_H264,
      KVM_CAPABILITY.HID,
      KVM_CAPABILITY.MSD,
      KVM_CAPABILITY.ATX,
    ],
  } as unknown as MachineListItem;
}

function makeStandardLinuxMachine(serverId: string): MachineListItem {
  return {
    serverId,
    nodeId: serverId,
    displayName: `Linux ${serverId}`,
    status: 'online',
    os: 'linux',
    capabilities: [
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.LINUX,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.LINUX_X11,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      REMOTE_DESKTOP_INPUT_CAPABILITY,
    ],
  } as unknown as MachineListItem;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  clientRegistry.latestHooks = null;
  clientRegistry.latestSnapshot = null;
  clientRegistry.releaseAll.mockClear();
});

describe('WebRTC AIKVM target OS protocol and client snapshot handling', () => {
  it('validates optional kvmTargetOs on remote_desktop.status while keeping backward compatibility', () => {
    const capToken = 'A'.repeat(43);
    const base = {
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId: 'req_kvm_status_0001',
      sessionId: 'sess_kvm_status_0001',
      capability: capToken,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: true,
    };
    expect(validateRemoteDesktopDaemonMessage(base).ok).toBe(true);
    expect(validateRemoteDesktopDaemonMessage({ ...base, kvmTargetOs: KVM_TARGET_OS.WINDOWS }).ok).toBe(true);
    expect(validateRemoteDesktopDaemonMessage({ ...base, kvmTargetOs: KVM_TARGET_OS.MACOS }).ok).toBe(true);
    expect(validateRemoteDesktopDaemonMessage({ ...base, kvmTargetOs: KVM_TARGET_OS.LINUX }).ok).toBe(true);
    expect(validateRemoteDesktopDaemonMessage({ ...base, kvmTargetOs: 'plan9' }).ok).toBe(false);
    expect(validateRemoteDesktopDaemonMessage({ ...base, kvmTargetOs: 42 }).ok).toBe(false);
  });

  it('stores kvmTargetOs in RemoteDesktopClient, preserves on partial STATUS, and clears on teardown', async () => {
    const actual = await vi.importActual<typeof import('../src/remote-desktop-client.js')>('../src/remote-desktop-client.js');
    const snapshots: RemoteDesktopSnapshot[] = [];
    const client = new actual.RemoteDesktopClient('srv-kvm-rd-client', {
      onSnapshot: (snap) => snapshots.push(snap),
    });

    const capToken = 'A'.repeat(43);
    const internal = client as unknown as {
      snapshot: RemoteDesktopSnapshot;
      requestId: string | null;
      sessionId: string | null;
      capability: string | null;
      handleServer: (msg: Record<string, unknown>) => Promise<void>;
      teardown: (reason: string) => void;
    };
    internal.requestId = 'req_kvm_status_0001';
    internal.sessionId = 'sess_kvm_status_0001';
    internal.capability = capToken;
    internal.snapshot = {
      ...internal.snapshot,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      selectedDisplayId: 'd1',
      layoutRevision: 1,
      displays: [{
        id: 'd1',
        label: 'D1',
        primary: true,
        available: true,
        width: 1280,
        height: 720,
        dpiScale: 1,
        rotation: 0,
      }],
    };

    const statusBase = {
      type: REMOTE_DESKTOP_MSG.STATUS,
      requestId: 'req_kvm_status_0001',
      sessionId: 'sess_kvm_status_0001',
      capability: capToken,
      mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
      inputEpoch: 1,
      state: REMOTE_DESKTOP_STATE.DIRECT,
      inputEnabled: true,
    };

    // Detected OS arrives.
    await internal.handleServer({ ...statusBase, kvmTargetOs: KVM_TARGET_OS.MACOS });
    expect(client.current().kvmTargetOs).toBe(KVM_TARGET_OS.MACOS);

    // Partial STATUS omitting kvmTargetOs preserves last known good value.
    await internal.handleServer({ ...statusBase, viewerCount: 2, controllerCount: 1 });
    expect(client.current().kvmTargetOs).toBe(KVM_TARGET_OS.MACOS);

    // New detected OS replaces previous value.
    await internal.handleServer({ ...statusBase, kvmTargetOs: KVM_TARGET_OS.WINDOWS });
    expect(client.current().kvmTargetOs).toBe(KVM_TARGET_OS.WINDOWS);

    // Teardown clears kvmTargetOs cleanly.
    internal.teardown(REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER);
    expect(client.current().kvmTargetOs).toBeUndefined();
    expect(snapshots.length).toBeGreaterThanOrEqual(4);
  });
});

describe('RemoteDesktopPanel WebRTC AIKVM target OS resolution and UI', () => {
  it('resolves priority saved pref > snapshot.kvmTargetOs > windows, shows prompt only when undetected & unsaved, and persists per machine', async () => {
    clientRegistry.latestSnapshot = makeSnapshot({ kvmTargetOs: undefined });
    const first = render(
      <RemoteDesktopPanel
        machine={makeKvmWebRtcMachine('kvm-a')}
        standalone
        active
      />,
    );

    await waitFor(() => expect(first.getByTestId('kvm-target-os-prompt')).toBeTruthy());
    const prompt = first.getByTestId('kvm-target-os-prompt');
    expect(prompt.style.position).toBe('absolute');

    const stageA = first.container.querySelector('.remote-desktop-stage') as HTMLElement;
    // Defaults to 'windows' (NOT the KVM box's own 'linux').
    expect(stageA.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.WINDOWS);

    // Clicking macOS in the prompt saves, hides prompt, updates targetPlatform, and releases held inputs.
    const macBtn = prompt.querySelectorAll('button')[1]!;
    fireEvent.click(macBtn);
    expect(localStorage.getItem('imcodes:kvm-target-os:kvm-a')).toBe(KVM_TARGET_OS.MACOS);
    expect(first.queryByTestId('kvm-target-os-prompt')).toBeNull();
    expect(stageA.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.MACOS);
    expect(clientRegistry.releaseAll).toHaveBeenCalled();

    // Even if snapshot later reports linux, explicit saved pref 'macos' wins.
    act(() => {
      clientRegistry.latestHooks?.onSnapshot(makeSnapshot({ kvmTargetOs: KVM_TARGET_OS.LINUX }));
    });
    expect(stageA.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.MACOS);

    // Switching back to auto uses snapshot.kvmTargetOs ('linux') and labels Auto with detected OS.
    const selector = first.getByTestId('kvm-target-os-selector') as HTMLSelectElement;
    selector.value = 'auto';
    fireEvent(selector, new Event('change', { bubbles: true }));
    expect(localStorage.getItem('imcodes:kvm-target-os:kvm-a')).toBeNull();
    expect(stageA.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.LINUX);
    expect(selector.options[0]!.textContent).toContain('kvm.target_os_auto_detected');
    expect(first.queryByTestId('kvm-target-os-prompt')).toBeNull();

    // Explicitly save macOS again, then switch to machine 'kvm-b' (unsaved & undetected).
    selector.value = KVM_TARGET_OS.MACOS;
    fireEvent(selector, new Event('change', { bubbles: true }));
    expect(localStorage.getItem('imcodes:kvm-target-os:kvm-a')).toBe(KVM_TARGET_OS.MACOS);

    clientRegistry.latestSnapshot = makeSnapshot({ kvmTargetOs: undefined });
    first.rerender(
      <RemoteDesktopPanel
        machine={makeKvmWebRtcMachine('kvm-b')}
        standalone
        active
      />,
    );
    await waitFor(() => expect(first.getByTestId('kvm-target-os-prompt')).toBeTruthy());
    expect(stageA.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.WINDOWS);
    first.unmount();

    // Remounting 'kvm-a' loads persisted 'macos' and never shows the prompt again.
    clientRegistry.latestSnapshot = makeSnapshot({ kvmTargetOs: undefined });
    const remountA = render(
      <RemoteDesktopPanel
        machine={makeKvmWebRtcMachine('kvm-a')}
        standalone
        active
      />,
    );
    await waitFor(() => {
      const stageRemount = remountA.container.querySelector('.remote-desktop-stage') as HTMLElement;
      expect(stageRemount.getAttribute('data-target-platform')).toBe(KVM_TARGET_OS.MACOS);
    });
    expect(remountA.queryByTestId('kvm-target-os-prompt')).toBeNull();
    remountA.unmount();
  });

  it('keeps non-KVM Remote Desktop targetPlatform untouched and never renders KVM Target OS UI', async () => {
    clientRegistry.latestSnapshot = makeSnapshot({ kvmTargetOs: undefined });
    const rendered = render(
      <RemoteDesktopPanel
        machine={makeStandardLinuxMachine('linux-host-1')}
        standalone
        active
      />,
    );

    await waitFor(() => {
      const stage = rendered.container.querySelector('.remote-desktop-stage') as HTMLElement;
      expect(stage.getAttribute('data-target-platform')).toBe('linux');
    });
    expect(rendered.queryByTestId('kvm-target-os-selector')).toBeNull();
    expect(rendered.queryByTestId('kvm-target-os-prompt')).toBeNull();
    rendered.unmount();
  });

  it('keeps ATX trigger and popover operable while WebRTC is reconnecting, preparing, or disconnected', async () => {
    for (const videoState of [
      REMOTE_DESKTOP_STATE.RECONNECTING,
      REMOTE_DESKTOP_STATE.PREPARING,
      REMOTE_DESKTOP_STATE.DISCONNECTED,
    ]) {
      kvmAtxRequestMock.mockClear();
      clientRegistry.latestSnapshot = makeSnapshot({ state: videoState, inputEnabled: false });
      const rendered = render(
        <RemoteDesktopPanel
          machine={makeKvmWebRtcMachine('kvm-off')}
          standalone
          active
        />,
      );
      await waitFor(() => {
        expect(rendered.container.querySelector('button.kvm-atx-trigger')).toBeTruthy();
      });
      const atxBtn = rendered.container.querySelector('button.kvm-atx-trigger') as HTMLButtonElement;
      expect(atxBtn.disabled).toBe(false);
      fireEvent.click(atxBtn);
      await waitFor(() => {
        expect(kvmAtxRequestMock).toHaveBeenCalledWith('kvm-off', 'status');
      });
      rendered.unmount();
    }

    // Hidden/inactive tab still disables ATX trigger.
    clientRegistry.latestSnapshot = makeSnapshot({ state: REMOTE_DESKTOP_STATE.DIRECT });
    const hidden = render(
      <RemoteDesktopPanel
        machine={makeKvmWebRtcMachine('kvm-hidden')}
        standalone
        active={false}
      />,
    );
    const hiddenBtn = hidden.container.querySelector('button.kvm-atx-trigger') as HTMLButtonElement;
    expect(hiddenBtn.disabled).toBe(true);
    hidden.unmount();
  });
});
