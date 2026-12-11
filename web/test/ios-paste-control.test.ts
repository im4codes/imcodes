/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pluginMocks = vi.hoisted(() => ({
  isSupported: vi.fn<() => Promise<{ supported?: boolean }>>(),
  syncOverlay: vi.fn<(opts: Record<string, unknown>) => Promise<{ ok?: boolean; visible?: boolean }>>(),
  hideOverlay: vi.fn<(opts?: { ownerId?: string }) => Promise<{ ok?: boolean }>>(),
  addListener: vi.fn(),
  listener: null as ((payload: unknown) => void) | null,
  removeListener: vi.fn<() => Promise<void>>(),
}));

vi.mock('@capacitor/core', () => ({
  registerPlugin: () => ({
    isSupported: () => pluginMocks.isSupported(),
    syncOverlay: (opts: Record<string, unknown>) => pluginMocks.syncOverlay(opts),
    hideOverlay: (opts?: { ownerId?: string }) => pluginMocks.hideOverlay(opts),
    addListener: async (_event: string, fn: (payload: unknown) => void) => {
      pluginMocks.listener = fn;
      pluginMocks.addListener(_event, fn);
      return { remove: pluginMocks.removeListener };
    },
  }),
}));

import {
  hideIosPasteOverlay,
  isElementTopmostForPasteOverlay,
  isIosNativePasteControlSupported,
  isNativeIosRuntime,
  parseNativePasteEvent,
  resetIosPasteControlStateForTests,
  resolveOpaqueButtonColors,
  subscribeIosNativePaste,
  syncIosPasteOverlay,
} from '../src/util/ios-paste-control.js';

function setCapacitorEnv(opts?: { native?: boolean; platform?: string; pluginAvailable?: boolean }) {
  if (!opts) {
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
    return;
  }
  (globalThis as { Capacitor?: unknown }).Capacitor = {
    isNativePlatform: () => !!opts.native,
    getPlatform: () => opts.platform ?? 'web',
    isPluginAvailable: (name: string) => (name === 'NativePasteControl' ? (opts.pluginAvailable ?? true) : true),
  };
}

describe('ios-paste-control utility', () => {
  beforeEach(() => {
    resetIosPasteControlStateForTests();
    pluginMocks.isSupported.mockReset().mockResolvedValue({ supported: true });
    pluginMocks.syncOverlay.mockReset().mockResolvedValue({ ok: true, visible: true });
    pluginMocks.hideOverlay.mockReset().mockResolvedValue({ ok: true });
    pluginMocks.addListener.mockReset();
    pluginMocks.removeListener.mockReset().mockResolvedValue(undefined);
    pluginMocks.listener = null;
    document.body.innerHTML = '';
    delete document.documentElement.dataset.theme;
  });

  afterEach(() => {
    setCapacitorEnv(undefined);
    vi.restoreAllMocks();
  });

  it('activates only on native iOS runtime and stays inert on web/android', async () => {
    setCapacitorEnv(undefined);
    expect(isNativeIosRuntime()).toBe(false);
    expect(await isIosNativePasteControlSupported()).toBe(false);

    setCapacitorEnv({ native: true, platform: 'android' });
    expect(isNativeIosRuntime()).toBe(false);
    expect(await isIosNativePasteControlSupported()).toBe(false);
    expect(pluginMocks.isSupported).not.toHaveBeenCalled();

    setCapacitorEnv({ native: true, platform: 'ios', pluginAvailable: true });
    expect(isNativeIosRuntime()).toBe(true);
    expect(await isIosNativePasteControlSupported()).toBe(true);
    expect(pluginMocks.isSupported).toHaveBeenCalledTimes(1);

    resetIosPasteControlStateForTests();
    pluginMocks.isSupported.mockResolvedValueOnce({ supported: false });
    expect(await isIosNativePasteControlSupported()).toBe(false);
  });

  it('parses text, base64 files, empty, and error nativePaste payloads safely', async () => {
    expect(parseNativePasteEvent(null)).toBeNull();
    expect(parseNativePasteEvent({ kind: 'text', text: 'abc' })).toBeNull();

    expect(parseNativePasteEvent({ ownerId: 'owner-1', kind: 'text', text: 'hello\nworld' })).toEqual({
      ownerId: 'owner-1',
      kind: 'text',
      text: 'hello\nworld',
    });

    const pngBytes = Buffer.from('fake-png-binary-content');
    const filesRes = parseNativePasteEvent({
      ownerId: 'owner-1',
      kind: 'files',
      files: [
        {
          name: 'screenshot.png',
          mimeType: 'image/png',
          base64: pngBytes.toString('base64'),
        },
      ],
    });
    expect(filesRes?.kind).toBe('files');
    if (filesRes?.kind === 'files') {
      expect(filesRes.files).toHaveLength(1);
      expect(filesRes.files[0].name).toBe('screenshot.png');
      expect(filesRes.files[0].type).toBe('image/png');
      expect(filesRes.files[0].size).toBe(pngBytes.byteLength);
    }

    expect(parseNativePasteEvent({ ownerId: 'owner-1', kind: 'empty', error: 'file_too_large' })).toEqual({
      ownerId: 'owner-1',
      kind: 'empty',
      error: 'file_too_large',
    });
  });

  it('coordinates multi-composer ownership and prevents non-owner hide races', async () => {
    setCapacitorEnv({ native: true, platform: 'ios' });

    const baseSync = {
      visible: true,
      x: 100,
      y: 700,
      width: 28,
      height: 28,
      cornerRadius: 14,
      backgroundColor: 'rgb(30, 41, 59)',
      foregroundColor: 'rgb(203, 213, 225)',
      disabled: false,
    };

    await syncIosPasteOverlay({ ownerId: 'composer-1', ...baseSync });
    await syncIosPasteOverlay({ ownerId: 'composer-1', ...baseSync });
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1);

    await syncIosPasteOverlay({ ownerId: 'composer-2', ...baseSync, y: 500 });
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(2);

    // Non-owner hiding composer-1 must NOT dismiss active composer-2 overlay
    await hideIosPasteOverlay('composer-1');
    expect(pluginMocks.hideOverlay).not.toHaveBeenCalled();

    // Active owner hiding composer-2 DOES dismiss
    await hideIosPasteOverlay('composer-2');
    expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId: 'composer-2' });
  });

  it('subscribes and dispatches nativePaste events and cleans up listener on unsubscribe', async () => {
    setCapacitorEnv({ native: true, platform: 'ios' });
    const received: unknown[] = [];
    const unsubscribe = subscribeIosNativePaste((ev) => received.push(ev));
    await vi.waitFor(() => expect(pluginMocks.addListener).toHaveBeenCalledTimes(1));

    pluginMocks.listener?.({ ownerId: 'composer-1', kind: 'text', text: 'pasted!' });
    expect(received).toEqual([{ ownerId: 'composer-1', kind: 'text', text: 'pasted!' }]);

    unsubscribe();
    pluginMocks.listener?.({ ownerId: 'composer-1', kind: 'text', text: 'ignored-after-unsub' });
    expect(received).toHaveLength(1);
    expect(pluginMocks.removeListener).toHaveBeenCalledTimes(1);
  });

  it('resolves translucent CSS button colors into opaque RGB values over theme ancestor', () => {
    const parent = document.createElement('div');
    parent.style.backgroundColor = 'rgb(15, 23, 42)';
    const btn = document.createElement('button');
    btn.style.backgroundColor = 'rgba(255, 255, 255, 0.1)';
    btn.style.color = 'rgb(203, 213, 225)';
    btn.style.borderTopLeftRadius = '999px';
    parent.appendChild(btn);
    document.body.appendChild(parent);

    const colors = resolveOpaqueButtonColors(btn);
    expect(colors.backgroundColor).toBe('rgb(39, 46, 63)');
    expect(colors.foregroundColor).toBe('rgb(203, 213, 225)');
    expect(colors.cornerRadius).toBe(999);
  });

  it('detects element visibility and occlusion via elementFromPoint across center and corners', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    const btn = document.createElement('button');
    document.body.appendChild(btn);
    btn.getBoundingClientRect = () => new DOMRect(300, 760, 28, 28);

    const modal = document.createElement('div');
    document.body.appendChild(modal);

    const elemSpy = vi.fn<() => Element | null>(() => btn);
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: elemSpy });

    expect(isElementTopmostForPasteOverlay(btn).visible).toBe(true);

    // Center covered by modal
    elemSpy.mockImplementation(() => modal);
    expect(isElementTopmostForPasteOverlay(btn).visible).toBe(false);

    // Only bottom-right corner covered by partial drawer/popover -> still considered occluded
    let call = 0;
    elemSpy.mockImplementation(() => {
      call += 1;
      return call === 5 ? modal : btn;
    });
    expect(isElementTopmostForPasteOverlay(btn).visible).toBe(false);

    // Disabled or hidden button
    elemSpy.mockImplementation(() => btn);
    btn.disabled = true;
    expect(isElementTopmostForPasteOverlay(btn).visible).toBe(false);
    btn.disabled = false;

    btn.style.display = 'none';
    expect(isElementTopmostForPasteOverlay(btn).visible).toBe(false);
  });
});
