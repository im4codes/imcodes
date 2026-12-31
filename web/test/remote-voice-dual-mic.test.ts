/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelRemoteVoiceCapturePrime,
  matchPcAppMicDeviceId,
  primeRemoteVoiceCapture,
  resetRemoteVoiceClientForTesting,
  resolvePcAppPhysicalFallbackDeviceId,
  type BrowserMicDeviceInfo,
  type PcAppMicDeviceInfo,
} from '../src/remote-voice-client.js';

const M3_PC_DEVICES: PcAppMicDeviceInfo[] = [
  {
    uid: '66B5E406-7A55-48B0-B28E-F9F600000003',
    name: 'KOCA’s iPhone 16 Microphone',
    transport: 'continuity',
    isDefault: false,
    isPhysical: false,
    clamshellClosed: true,
  },
  {
    uid: 'AppleUSBAudioEngine:LG Electronics Inc.:USB Audio:20141000:1',
    name: 'LG UltraFine Display Audio',
    transport: 'usb',
    isDefault: true,
    isPhysical: true,
    clamshellClosed: true,
  },
  {
    uid: 'AppleUSBAudioEngine:LG Electronics Inc.:USB Audio:21141000:1',
    name: 'LG UltraFine Display Audio',
    transport: 'usb',
    isDefault: false,
    isPhysical: true,
    clamshellClosed: true,
  },
  {
    uid: 'B477E961-57FB-4EB5-B0E7-E4F400000003',
    name: 'KOCA’s iPhone 12 PRO Microphone',
    transport: 'continuity',
    isDefault: false,
    isPhysical: false,
    clamshellClosed: true,
  },
  {
    uid: 'BuiltInMicrophoneDevice',
    name: 'MacBook Pro Microphone',
    transport: 'builtin',
    isDefault: false,
    isPhysical: true,
    clamshellClosed: true,
  },
  {
    uid: 'OrayVirtualAudioDevice_UID',
    name: 'OrayVirtualAudioDevice',
    transport: 'virtual',
    isDefault: false,
    isPhysical: false,
    clamshellClosed: true,
  },
];

const LG_UID_DEFAULT = 'AppleUSBAudioEngine:LG Electronics Inc.:USB Audio:20141000:1';
const LG_UID_TWIN = 'AppleUSBAudioEngine:LG Electronics Inc.:USB Audio:21141000:1';

describe('remote-voice dual identical physical mic matching', () => {
  afterEach(() => {
    resetRemoteVoiceClientForTesting();
    vi.unstubAllGlobals();
  });

  it('disambiguates m3 dual LG UltraFine USB mics (with Chromium VID:PID labels and groupId) for both default and non-default twin', () => {
    const browserDevices: BrowserMicDeviceInfo[] = [
      {
        kind: 'audioinput',
        deviceId: 'default',
        label: 'Default - LG UltraFine Display Audio (043e:9a40)',
        groupId: 'grp-lg-1',
      },
      {
        kind: 'audioinput',
        deviceId: 'lg-browser-1',
        label: 'LG UltraFine Display Audio (043e:9a40)',
        groupId: 'grp-lg-1',
      },
      {
        kind: 'audioinput',
        deviceId: 'lg-browser-2',
        label: 'LG UltraFine Display Audio (043e:9a40)',
        groupId: 'grp-lg-2',
      },
      {
        kind: 'audioinput',
        deviceId: 'builtin-browser',
        label: 'MacBook Pro Microphone (Built-in)',
        groupId: 'grp-builtin',
      },
      {
        kind: 'audioinput',
        deviceId: 'iphone-16-browser',
        label: 'KOCA’s iPhone 16 Microphone',
        groupId: 'grp-ip16',
      },
      {
        kind: 'audioinput',
        deviceId: 'oray-browser',
        label: 'OrayVirtualAudioDevice',
        groupId: 'grp-oray',
      },
    ];

    expect(matchPcAppMicDeviceId(LG_UID_DEFAULT, M3_PC_DEVICES, browserDevices)).toBe('lg-browser-1');
    expect(matchPcAppMicDeviceId(LG_UID_TWIN, M3_PC_DEVICES, browserDevices)).toBe('lg-browser-2');
  });

  it('handles localized Default prefix and falls back to browser default deviceId when groupId is missing or shared', () => {
    const sharedGroupBrowser: BrowserMicDeviceInfo[] = [
      {
        kind: 'audioinput',
        deviceId: 'default',
        label: '默认 - LG UltraFine Display Audio (043e:9a40)',
        groupId: 'grp-shared',
      },
      {
        kind: 'audioinput',
        deviceId: 'lg-browser-1',
        label: 'LG UltraFine Display Audio (043e:9a40)',
        groupId: 'grp-shared',
      },
      {
        kind: 'audioinput',
        deviceId: 'lg-browser-2',
        label: 'LG UltraFine Display Audio (043e:9a40)',
        groupId: 'grp-shared',
      },
    ];
    expect(matchPcAppMicDeviceId(LG_UID_DEFAULT, M3_PC_DEVICES, sharedGroupBrowser)).toBe('default');

    const emptyGroupBrowser: BrowserMicDeviceInfo[] = [
      {
        kind: 'audioinput',
        deviceId: 'default',
        label: 'Default - LG UltraFine Display Audio (043e:9a40)',
        groupId: '',
      },
      {
        kind: 'audioinput',
        deviceId: 'lg-browser-1',
        label: 'LG UltraFine Display Audio (043e:9a40)',
        groupId: '',
      },
      {
        kind: 'audioinput',
        deviceId: 'lg-browser-2',
        label: 'LG UltraFine Display Audio (043e:9a40)',
        groupId: '',
      },
    ];
    expect(matchPcAppMicDeviceId(LG_UID_DEFAULT, M3_PC_DEVICES, emptyGroupBrowser)).toBe('default');
  });

  it('never uses a mismatched OS default label belonging to a different mic', () => {
    const mismatchedDefaultBrowser: BrowserMicDeviceInfo[] = [
      {
        kind: 'audioinput',
        deviceId: 'default',
        label: 'Default - MacBook Pro Microphone (Built-in)',
        groupId: 'grp-builtin',
      },
      {
        kind: 'audioinput',
        deviceId: 'lg-browser-1',
        label: 'LG UltraFine Display Audio (043e:9a40)',
        groupId: 'grp-lg-1',
      },
      {
        kind: 'audioinput',
        deviceId: 'lg-browser-2',
        label: 'LG UltraFine Display Audio (043e:9a40)',
        groupId: 'grp-lg-2',
      },
      {
        kind: 'audioinput',
        deviceId: 'builtin-browser',
        label: 'MacBook Pro Microphone (Built-in)',
        groupId: 'grp-builtin',
      },
    ];
    // Should NOT return 'default' (which is BuiltIn) and should pick a safe verified physical LG mic instead.
    expect(matchPcAppMicDeviceId(LG_UID_DEFAULT, M3_PC_DEVICES, mismatchedDefaultBrowser)).toBe('lg-browser-1');
  });

  it('picks a healthy safe physical twin and fails over between twin LG mics without touching Continuity, Virtual, or clamshell-closed built-in', () => {
    const thirdDefaultPc = M3_PC_DEVICES.map((d) => ({
      ...d,
      isDefault: d.uid === 'BuiltInMicrophoneDevice',
    }));
    const browserDevices: BrowserMicDeviceInfo[] = [
      { kind: 'audioinput', deviceId: 'default', label: 'Default - MacBook Pro Microphone', groupId: 'grp-builtin' },
      { kind: 'audioinput', deviceId: 'lg-browser-1', label: 'LG UltraFine Display Audio', groupId: 'grp-lg-1' },
      { kind: 'audioinput', deviceId: 'lg-browser-2', label: 'LG UltraFine Display Audio', groupId: 'grp-lg-2' },
      { kind: 'audioinput', deviceId: 'builtin-browser', label: 'MacBook Pro Microphone', groupId: 'grp-builtin' },
      { kind: 'audioinput', deviceId: 'iphone-16-browser', label: 'KOCA’s iPhone 16 Microphone', groupId: 'grp-ip16' },
      { kind: 'audioinput', deviceId: 'oray-browser', label: 'OrayVirtualAudioDevice', groupId: 'grp-oray' },
    ];

    expect(matchPcAppMicDeviceId(LG_UID_DEFAULT, thirdDefaultPc, browserDevices)).toBe('lg-browser-1');
    // Stalled first LG fails over to second LG (never BuiltIn clamshellClosed, iPhone Continuity, or Oray Virtual).
    expect(resolvePcAppPhysicalFallbackDeviceId('lg-browser-1', LG_UID_DEFAULT, thirdDefaultPc, browserDevices)).toBe('lg-browser-2');
    // When 'default' is stalled on m3 (grp-lg-1), failover skips grp-lg-1 and chooses lg-browser-2.
    const m3Browser: BrowserMicDeviceInfo[] = [
      { kind: 'audioinput', deviceId: 'default', label: 'Default - LG UltraFine Display Audio', groupId: 'grp-lg-1' },
      { kind: 'audioinput', deviceId: 'lg-browser-1', label: 'LG UltraFine Display Audio', groupId: 'grp-lg-1' },
      { kind: 'audioinput', deviceId: 'lg-browser-2', label: 'LG UltraFine Display Audio', groupId: 'grp-lg-2' },
      { kind: 'audioinput', deviceId: 'builtin-browser', label: 'MacBook Pro Microphone', groupId: 'grp-builtin' },
      { kind: 'audioinput', deviceId: 'iphone-16-browser', label: 'KOCA’s iPhone 16 Microphone', groupId: 'grp-ip16' },
      { kind: 'audioinput', deviceId: 'oray-browser', label: 'OrayVirtualAudioDevice', groupId: 'grp-oray' },
    ];
    expect(resolvePcAppPhysicalFallbackDeviceId('default', LG_UID_DEFAULT, M3_PC_DEVICES, m3Browser)).toBe('lg-browser-2');
    // When both LGs are exhausted, clamshell-closed BuiltIn / Continuity / Virtual remain forbidden.
    expect(resolvePcAppPhysicalFallbackDeviceId('lg-browser-2', LG_UID_TWIN, M3_PC_DEVICES, [
      { kind: 'audioinput', deviceId: 'lg-browser-2', label: 'LG UltraFine Display Audio', groupId: 'grp-lg-2' },
      { kind: 'audioinput', deviceId: 'builtin-browser', label: 'MacBook Pro Microphone', groupId: 'grp-builtin' },
      { kind: 'audioinput', deviceId: 'iphone-16-browser', label: 'KOCA’s iPhone 16 Microphone', groupId: 'grp-ip16' },
      { kind: 'audioinput', deviceId: 'oray-browser', label: 'OrayVirtualAudioDevice', groupId: 'grp-oray' },
    ])).toBeUndefined();
  });

  it('fails closed as ambiguous with zero getUserMedia calls on mixed-safety or unverified-metadata name collisions', async () => {
    const browserSameName: BrowserMicDeviceInfo[] = [
      { kind: 'audioinput', deviceId: 'dev-a', label: 'Studio Mic', groupId: 'grp-a' },
      { kind: 'audioinput', deviceId: 'dev-b', label: 'Studio Mic', groupId: 'grp-b' },
    ];

    const collisionSets: PcAppMicDeviceInfo[][] = [
      // physical + continuity
      [
        { uid: 'uid-phys', name: 'Studio Mic', transport: 'usb', isPhysical: true, isDefault: false },
        { uid: 'uid-cont', name: 'Studio Mic', transport: 'continuity', isPhysical: false, isDefault: false },
      ],
      // physical + airplay
      [
        { uid: 'uid-phys', name: 'Studio Mic', transport: 'usb', isPhysical: true, isDefault: false },
        { uid: 'uid-ap', name: 'Studio Mic', transport: 'airplay', isPhysical: false, isDefault: false },
      ],
      // physical + virtual
      [
        { uid: 'uid-phys', name: 'Studio Mic', transport: 'usb', isPhysical: true, isDefault: false },
        { uid: 'uid-virt', name: 'Studio Mic', transport: 'virtual', isPhysical: false, isDefault: false },
      ],
      // physical + clamshell-closed built-in
      [
        { uid: 'uid-phys', name: 'Studio Mic', transport: 'usb', isPhysical: true, isDefault: false },
        { uid: 'uid-closed', name: 'Studio Mic', transport: 'builtin', isPhysical: true, clamshellClosed: true, isDefault: false },
      ],
      // missing isPhysical metadata without default entry
      [
        { uid: 'uid-phys', name: 'Studio Mic', transport: 'usb', isDefault: true },
        { uid: 'uid-other', name: 'Studio Mic', transport: 'usb', isDefault: false },
      ],
    ];

    for (const pcDevices of collisionSets) {
      expect(matchPcAppMicDeviceId('uid-phys', pcDevices, browserSameName)).toBeUndefined();
    }

    const getUserMedia = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => browserSameName),
        getUserMedia,
      },
    });
    vi.stubGlobal('AudioContext', class FakeAudioContext {
      state = 'running';
      sampleRate = 16_000;
      destination = {};
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
      resume() { return Promise.resolve(); }
      close() { return Promise.resolve(); }
    });
    vi.stubGlobal('__IMCODES_PC_APP__', {
      isElectron: true,
      platform: 'darwin',
      voice: {
        getInputDevice: vi.fn(async () => 'uid-phys'),
        getInputDevices: vi.fn(async () => collisionSets[0]),
      },
    });
    const onError = vi.fn();
    const token = Symbol('mixed-collision');
    expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: token, onError })).toBe(true);
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalled();
    });
    expect(String(onError.mock.calls[0]?.[0] ?? '')).toContain('mic_ambiguous:uid-phys');
    expect(getUserMedia).not.toHaveBeenCalled();
    cancelRemoteVoiceCapturePrime(token);
  });

  it('fails closed with zero getUserMedia calls on ambiguous collision even when a third unrelated physical mic exists', async () => {
    const pcDevices: PcAppMicDeviceInfo[] = [
      { uid: 'uid-phys', name: 'Studio Mic', transport: 'usb', isPhysical: true, isDefault: false },
      { uid: 'uid-virt', name: 'Studio Mic', transport: 'virtual', isPhysical: false, isDefault: false },
      { uid: 'uid-desk', name: 'Desk USB Mic', transport: 'usb', isPhysical: true, isDefault: true },
    ];
    const browserDevices: BrowserMicDeviceInfo[] = [
      { kind: 'audioinput', deviceId: 'dev-a', label: 'Studio Mic', groupId: 'grp-a' },
      { kind: 'audioinput', deviceId: 'dev-b', label: 'Studio Mic', groupId: 'grp-b' },
      { kind: 'audioinput', deviceId: 'desk-mic', label: 'Desk USB Mic', groupId: 'grp-desk' },
    ];
    const getUserMedia = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => browserDevices),
        getUserMedia,
      },
    });
    vi.stubGlobal('AudioContext', class FakeAudioContext {
      state = 'running';
      sampleRate = 16_000;
      destination = {};
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
      resume() { return Promise.resolve(); }
      close() { return Promise.resolve(); }
    });
    vi.stubGlobal('__IMCODES_PC_APP__', {
      isElectron: true,
      platform: 'darwin',
      voice: {
        getInputDevice: vi.fn(async () => 'uid-phys'),
        getInputDevices: vi.fn(async () => pcDevices),
      },
    });
    const onError = vi.fn();
    const token = Symbol('mixed-collision-with-desk');
    expect(primeRemoteVoiceCapture({ allowPrompt: true, ownerToken: token, onError })).toBe(true);
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalled();
    });
    expect(String(onError.mock.calls[0]?.[0] ?? '')).toContain('mic_ambiguous:uid-phys');
    expect(getUserMedia).not.toHaveBeenCalled();
    cancelRemoteVoiceCapturePrime(token);
  });

  it('never returns default alias or skips both twins during failover when groupId is empty or shared', () => {
    // Direction A: empty groupId, explicit browser-lg-1 stalls -> must return browser-lg-2, never 'default'.
    const emptyGroupBrowser: BrowserMicDeviceInfo[] = [
      { kind: 'audioinput', deviceId: 'default', label: 'Default - LG UltraFine Display Audio', groupId: '' },
      { kind: 'audioinput', deviceId: 'lg-browser-1', label: 'LG UltraFine Display Audio', groupId: '' },
      { kind: 'audioinput', deviceId: 'lg-browser-2', label: 'LG UltraFine Display Audio', groupId: '' },
    ];
    expect(resolvePcAppPhysicalFallbackDeviceId('lg-browser-1', LG_UID_TWIN, M3_PC_DEVICES, emptyGroupBrowser)).toBe('lg-browser-2');
    expect(resolvePcAppPhysicalFallbackDeviceId('lg-browser-1', LG_UID_DEFAULT, M3_PC_DEVICES, emptyGroupBrowser)).toBe('lg-browser-2');

    // Direction B: shared non-empty groupId, 'default' stalls -> must NOT exclude both LGs; returns concrete lg-browser-1.
    const sharedGroupBrowser: BrowserMicDeviceInfo[] = [
      { kind: 'audioinput', deviceId: 'default', label: 'Default - LG UltraFine Display Audio', groupId: 'grp-shared' },
      { kind: 'audioinput', deviceId: 'lg-browser-1', label: 'LG UltraFine Display Audio', groupId: 'grp-shared' },
      { kind: 'audioinput', deviceId: 'lg-browser-2', label: 'LG UltraFine Display Audio', groupId: 'grp-shared' },
    ];
    expect(resolvePcAppPhysicalFallbackDeviceId('default', LG_UID_DEFAULT, M3_PC_DEVICES, sharedGroupBrowser)).toBe('lg-browser-1');
  });

  it('rejects explicitly restricted single-candidate mics and empty-label default whose groupId belongs to a restricted device', () => {
    const singleRestrictedBrowser: BrowserMicDeviceInfo[] = [
      { kind: 'audioinput', deviceId: 'iphone-id', label: 'KOCA’s iPhone 16 Microphone', groupId: 'grp-ip16' },
      { kind: 'audioinput', deviceId: 'oray-id', label: 'OrayVirtualAudioDevice', groupId: 'grp-oray' },
      { kind: 'audioinput', deviceId: 'builtin-id', label: 'MacBook Pro Microphone', groupId: 'grp-builtin' },
    ];
    expect(matchPcAppMicDeviceId('66B5E406-7A55-48B0-B28E-F9F600000003', M3_PC_DEVICES, singleRestrictedBrowser)).toBeUndefined();
    expect(matchPcAppMicDeviceId('OrayVirtualAudioDevice_UID', M3_PC_DEVICES, singleRestrictedBrowser)).toBeUndefined();
    expect(matchPcAppMicDeviceId('BuiltInMicrophoneDevice', M3_PC_DEVICES, singleRestrictedBrowser)).toBeUndefined();

    // Empty-label 'default' whose groupId uniquely identifies the Continuity iPhone must NEVER return 'default'.
    const emptyDefaultPointingToIphone: BrowserMicDeviceInfo[] = [
      { kind: 'audioinput', deviceId: 'default', label: '', groupId: 'grp-ip16' },
      { kind: 'audioinput', deviceId: 'lg-browser-1', label: 'LG UltraFine Display Audio', groupId: 'grp-lg-1' },
      { kind: 'audioinput', deviceId: 'lg-browser-2', label: 'LG UltraFine Display Audio', groupId: 'grp-lg-2' },
      { kind: 'audioinput', deviceId: 'iphone-id', label: 'KOCA’s iPhone 16 Microphone', groupId: 'grp-ip16' },
    ];
    expect(matchPcAppMicDeviceId(LG_UID_DEFAULT, M3_PC_DEVICES, emptyDefaultPointingToIphone)).toBe('lg-browser-1');
  });
});
