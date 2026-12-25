/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pluginMocks = vi.hoisted(() => ({
  isSupported: vi.fn<() => Promise<{ supported?: boolean }>>(),
  syncOverlay: vi.fn<(opts: Record<string, unknown>) => Promise<{
    ok?: boolean;
    visible?: boolean;
    suspended?: boolean;
    currentOwnerId?: string | null;
    stateVersion?: number;
  }>>(),
  hideOverlay: vi.fn<(opts?: { ownerId?: string }) => Promise<{
    ok?: boolean;
    currentOwnerId?: string | null;
    stateVersion?: number;
  }>>(),
  addListener: vi.fn(),
  listener: null as ((payload: unknown) => void) | null,
  listeners: new Map<string, (payload: unknown) => void>(),
  removeListener: vi.fn<() => Promise<void>>(),
}));

vi.mock('@capacitor/core', () => ({
  registerPlugin: () => ({
    isSupported: () => pluginMocks.isSupported(),
    syncOverlay: (opts: Record<string, unknown>) => pluginMocks.syncOverlay(opts),
    hideOverlay: (opts?: { ownerId?: string; preserveInFlight?: boolean }) => pluginMocks.hideOverlay(opts),
    addListener: async (event: string, fn: (payload: unknown) => void) => {
      await pluginMocks.addListener(event, fn);
      pluginMocks.listeners.set(event, fn);
      if (event === 'nativePaste') {
        pluginMocks.listener = fn;
      }
      return { remove: pluginMocks.removeListener };
    },
  }),
}));

import {
  canSyncIosPasteOverlay,
  hideIosPasteOverlay,
  isElementTopmostForPasteOverlay,
  isIosNativePasteControlSupported,
  isNativeIosRuntime,
  parseNativePasteEvent,
  registerIosPasteConsumer,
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

const BASE_SYNC = {
  scopeEpoch: 1,
  pasteSeq: 1,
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

describe('ios-paste-control utility', () => {
  beforeEach(() => {
    pluginMocks.isSupported.mockReset().mockResolvedValue({ supported: true });
    pluginMocks.syncOverlay.mockReset().mockResolvedValue({ ok: true, visible: true });
    pluginMocks.hideOverlay.mockReset().mockResolvedValue({ ok: true });
    pluginMocks.addListener.mockReset().mockResolvedValue(undefined);
    pluginMocks.removeListener.mockReset().mockResolvedValue(undefined);
    resetIosPasteControlStateForTests();
    pluginMocks.listener = null;
    pluginMocks.listeners.clear();
    document.body.innerHTML = '';
    delete document.documentElement.dataset.theme;
  });

  afterEach(() => {
    setCapacitorEnv(undefined);
    document.documentElement.style.zoom = '';
    document.documentElement.style.removeProperty('--imcodes-ui-zoom');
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

  it('parses text, base64 files, empty, error, and scopeEpoch/pasteSeq metadata safely', async () => {
    expect(parseNativePasteEvent(null)).toBeNull();
    expect(parseNativePasteEvent({ kind: 'text', text: 'abc' })).toBeNull();

    expect(parseNativePasteEvent({
      ownerId: 'owner-1',
      scopeEpoch: 3,
      pasteSeq: 7,
      kind: 'text',
      text: 'hello\nworld',
    })).toEqual({
      ownerId: 'owner-1',
      scopeEpoch: 3,
      pasteSeq: 7,
      kind: 'text',
      text: 'hello\nworld',
    });

    const pngBytes = Buffer.from('fake-png-binary-content');
    const filesRes = parseNativePasteEvent({
      ownerId: 'owner-1',
      scopeEpoch: 4,
      pasteSeq: 9,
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
    expect(filesRes?.scopeEpoch).toBe(4);
    expect(filesRes?.pasteSeq).toBe(9);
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

  it('coordinates multi-composer confirmation, transfers ownership cleanly, and blocks non-owner hide races', async () => {
    setCapacitorEnv({ native: true, platform: 'ios' });
    const ownerStatesA: Array<string | null> = [];
    const ownerStatesB: Array<string | null> = [];
    const regA = registerIosPasteConsumer('composer-1', {
      onPaste: () => {},
      onOwnerChange: (owner) => ownerStatesA.push(owner),
    });
    const regB = registerIosPasteConsumer('composer-2', {
      onPaste: () => {},
      onOwnerChange: (owner) => ownerStatesB.push(owner),
    });
    expect(await regA.readyPromise).toBe(true);
    expect(await regB.readyPromise).toBe(true);

    expect(await syncIosPasteOverlay({ ownerId: 'composer-1', ...BASE_SYNC })).toBe(true);
    expect(await syncIosPasteOverlay({ ownerId: 'composer-1', ...BASE_SYNC })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1);
    expect(ownerStatesA.at(-1)).toBe('composer-1');

    // Transfer to composer-2 immediately notifies composer-1 of loss
    expect(await syncIosPasteOverlay({ ownerId: 'composer-2', ...BASE_SYNC, y: 500 })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(2);
    expect(ownerStatesA.at(-1)).toBe('composer-2');
    expect(ownerStatesB.at(-1)).toBe('composer-2');

    // Non-owner hiding composer-1 must NOT dismiss active composer-2 overlay
    await hideIosPasteOverlay('composer-1');
    expect(pluginMocks.hideOverlay).not.toHaveBeenCalled();

    // Active owner hiding composer-2 DOES dismiss and broadcasts null
    await hideIosPasteOverlay('composer-2');
    expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId: 'composer-2' });
    expect(ownerStatesB.at(-1)).toBeNull();

    regA.unregister();
    regB.unregister();
  });

  it('refuses confirmation when listener fails or syncOverlay fails/rejects, and retries identical geometry cleanly', async () => {
    setCapacitorEnv({ native: true, platform: 'ios' });

    // Listener failure blocks activation, and subsequent retry recovers
    pluginMocks.addListener.mockImplementation(async (event: string) => {
      if (event === 'nativePaste') throw new Error('listener_failed');
    });
    const failedReg = registerIosPasteConsumer('composer-fail', {
      onPaste: () => {},
      onOwnerChange: () => {},
    });
    expect(await failedReg.readyPromise).toBe(false);
    expect(await syncIosPasteOverlay({ ownerId: 'composer-fail', ...BASE_SYNC })).toBe(false);
    expect(pluginMocks.syncOverlay).not.toHaveBeenCalled();
    failedReg.unregister();
    pluginMocks.addListener.mockReset().mockResolvedValue(undefined);

    const ownerEvents: Array<string | null> = [];
    const okReg = registerIosPasteConsumer('composer-ok', {
      onPaste: () => {},
      onOwnerChange: (owner) => ownerEvents.push(owner),
    });
    expect(await okReg.readyPromise).toBe(true);

    // Explicit visible:false response never confirms and does NOT cache deduplication key
    pluginMocks.syncOverlay.mockResolvedValueOnce({ ok: true, visible: false });
    expect(await syncIosPasteOverlay({ ownerId: 'composer-ok', ...BASE_SYNC })).toBe(false);
    expect(ownerEvents.at(-1)).toBeNull();

    // Rejection also does not poison dedupe key
    pluginMocks.syncOverlay.mockRejectedValueOnce(new Error('ipc_error'));
    expect(await syncIosPasteOverlay({ ownerId: 'composer-ok', ...BASE_SYNC })).toBe(false);

    // Identical geometry retries and confirms when native returns visible:true
    pluginMocks.syncOverlay.mockResolvedValueOnce({ ok: true, visible: true });
    expect(await syncIosPasteOverlay({ ownerId: 'composer-ok', ...BASE_SYNC })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(3);
    expect(ownerEvents.at(-1)).toBe('composer-ok');

    // In-flight sync cancelled by hide or unmount still triggers hideOverlay and ignores late resolution
    let resolvePending!: (val: { ok: boolean; visible: boolean }) => void;
    pluginMocks.syncOverlay.mockImplementationOnce(() => new Promise((r) => { resolvePending = r; }));
    const inFlight = syncIosPasteOverlay({ ownerId: 'composer-ok', ...BASE_SYNC, y: 650 });
    await vi.waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(4));
    await hideIosPasteOverlay('composer-ok');
    expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId: 'composer-ok' });
    expect(ownerEvents.at(-1)).toBeNull();
    resolvePending({ ok: true, visible: true });
    expect(await inFlight).toBe(false);
    expect(ownerEvents.at(-1)).toBeNull();

    // Unmount during a pending sync also triggers hideOverlay even after consumer removal
    pluginMocks.hideOverlay.mockClear();
    let resolvePendingUnmount!: (val: { ok: boolean; visible: boolean }) => void;
    pluginMocks.syncOverlay.mockImplementationOnce(() => new Promise((r) => { resolvePendingUnmount = r; }));
    const inFlightUnmount = syncIosPasteOverlay({ ownerId: 'composer-ok', ...BASE_SYNC, y: 640 });
    await vi.waitFor(() => expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(5));
    okReg.unregister();
    await vi.waitFor(() => expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId: 'composer-ok' }));
    resolvePendingUnmount({ ok: true, visible: true });
    expect(await inFlightUnmount).toBe(false);

    // Passive 'refresh' never preempts an active owner; explicit 'claim' transfers; hide broadcasts releasedOwnerId
    resetIosPasteControlStateForTests();
    pluginMocks.syncOverlay.mockReset().mockResolvedValue({ ok: true, visible: true });
    const aEvents: Array<{ owner: string | null; released?: string }> = [];
    const bEvents: Array<{ owner: string | null; released?: string }> = [];
    const regA = registerIosPasteConsumer('owner-a', {
      onPaste: () => {},
      onOwnerChange: (owner, meta) => aEvents.push({ owner, released: meta?.releasedOwnerId }),
    });
    const regB = registerIosPasteConsumer('owner-b', {
      onPaste: () => {},
      onOwnerChange: (owner, meta) => bEvents.push({ owner, released: meta?.releasedOwnerId }),
    });
    expect(await regA.readyPromise).toBe(true);
    expect(await regB.readyPromise).toBe(true);

    expect(await syncIosPasteOverlay({ ownerId: 'owner-a', ...BASE_SYNC, intent: 'claim' })).toBe(true);
    expect(canSyncIosPasteOverlay('owner-b', 'refresh')).toBe(false);
    expect(canSyncIosPasteOverlay('owner-a', 'refresh')).toBe(true);
    expect(await syncIosPasteOverlay({ ownerId: 'owner-b', ...BASE_SYNC, x: 100, intent: 'refresh' })).toBe(false);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1);
    expect(aEvents.at(-1)?.owner).toBe('owner-a');

    // Explicit claim transfers cleanly and strips internal intent field from native bridge payload
    expect(await syncIosPasteOverlay({ ownerId: 'owner-b', ...BASE_SYNC, x: 100, intent: 'claim' })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(2);
    expect('intent' in (pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] ?? {})).toBe(false);
    expect(aEvents.map((e) => e.owner)).toEqual(['owner-a', null, 'owner-b']);
    expect(bEvents.at(-1)?.owner).toBe('owner-b');

    // Hiding owner-b notifies owner-a with releasedOwnerId so owner-a can re-acquire with refresh
    await hideIosPasteOverlay('owner-b');
    expect(aEvents.at(-1)).toEqual({ owner: null, released: 'owner-b' });
    expect(canSyncIosPasteOverlay('owner-a', 'refresh')).toBe(true);
    expect(await syncIosPasteOverlay({ ownerId: 'owner-a', ...BASE_SYNC, intent: 'refresh' })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(3);
    regA.unregister();
    regB.unregister();
  });

  it('preserves native A revocability when B takeover fails, keeps B isolated from A cleanup, and isolates stale receipts', async () => {
    setCapacitorEnv({ native: true, platform: 'ios' });

    // Stateful native UIKit mock matching AuthSessionPlugin.swift syncOverlay / hideOverlayOnMain
    let nativeVisibleOwner: string | null = null;
    pluginMocks.syncOverlay.mockImplementation(async (opts) => {
      const ownerId = String(opts.ownerId);
      const valid = opts.visible === true && !opts.disabled && Number(opts.width) > 1 && Number(opts.height) > 1;
      if (!valid) {
        if (nativeVisibleOwner === ownerId) nativeVisibleOwner = null;
        return { ok: true, visible: false };
      }
      nativeVisibleOwner = ownerId;
      return { ok: true, visible: true };
    });
    pluginMocks.hideOverlay.mockImplementation(async (opts) => {
      const scopedOwner = opts?.ownerId;
      if (!scopedOwner || nativeVisibleOwner === scopedOwner) {
        nativeVisibleOwner = null;
      }
      return { ok: true };
    });

    const eventsA: Array<{ owner: string | null; released?: string }> = [];
    const eventsB: Array<{ owner: string | null; released?: string }> = [];
    const regA = registerIosPasteConsumer('owner-a', {
      onPaste: () => {},
      onOwnerChange: (owner, meta) => eventsA.push({ owner, released: meta?.releasedOwnerId }),
    });
    const regB = registerIosPasteConsumer('owner-b', {
      onPaste: () => {},
      onOwnerChange: (owner, meta) => eventsB.push({ owner, released: meta?.releasedOwnerId }),
    });
    const regC = registerIosPasteConsumer('owner-c', {
      onPaste: () => {},
      onOwnerChange: () => {},
    });
    expect(await regA.readyPromise).toBe(true);
    expect(await regB.readyPromise).toBe(true);
    expect(await regC.readyPromise).toBe(true);

    // 1. A confirms on native; B claim fails with visible:false -> native A stays visible and revocable
    expect(await syncIosPasteOverlay({ ownerId: 'owner-a', ...BASE_SYNC, intent: 'claim' })).toBe(true);
    expect(nativeVisibleOwner).toBe('owner-a');
    expect(await syncIosPasteOverlay({ ownerId: 'owner-b', ...BASE_SYNC, width: 0, intent: 'claim' })).toBe(false);
    expect(nativeVisibleOwner).toBe('owner-a');
    expect(canSyncIosPasteOverlay('owner-b', 'refresh')).toBe(false);

    // Occluding/hiding A after failed B takeover MUST dispatch hideOverlay(owner-a) and clear nativeVisibleOwner
    pluginMocks.hideOverlay.mockClear();
    await hideIosPasteOverlay('owner-a');
    expect(pluginMocks.hideOverlay).toHaveBeenCalledTimes(1);
    expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId: 'owner-a' });
    expect(nativeVisibleOwner).toBeNull();
    expect(eventsB.at(-1)?.released).toBe('owner-a');

    // 2. A confirms; B rejects IPC -> unmounting/unregistering A still revokes native A
    expect(await syncIosPasteOverlay({ ownerId: 'owner-a', ...BASE_SYNC, intent: 'claim' })).toBe(true);
    expect(nativeVisibleOwner).toBe('owner-a');
    pluginMocks.syncOverlay.mockRejectedValueOnce(new Error('transient_ipc_error'));
    expect(await syncIosPasteOverlay({ ownerId: 'owner-b', ...BASE_SYNC, x: 100, intent: 'claim' })).toBe(false);
    expect(nativeVisibleOwner).toBe('owner-a');
    pluginMocks.hideOverlay.mockClear();
    regA.unregister();
    await vi.waitFor(() => expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId: 'owner-a' }));
    expect(nativeVisibleOwner).toBeNull();

    // 3. Re-register A: A confirms -> B claims in-flight -> A hides mid-flight (hides A without cancelling B) -> B succeeds
    const regA2 = registerIosPasteConsumer('owner-a', { onPaste: () => {}, onOwnerChange: () => {} });
    expect(await regA2.readyPromise).toBe(true);
    expect(await syncIosPasteOverlay({ ownerId: 'owner-a', ...BASE_SYNC, intent: 'claim' })).toBe(true);
    expect(nativeVisibleOwner).toBe('owner-a');

    let resolveTakeoverB!: (res: { ok: boolean; visible: boolean }) => void;
    pluginMocks.syncOverlay.mockImplementationOnce(() => new Promise((r) => { resolveTakeoverB = r; }));
    const takeoverPromiseB = syncIosPasteOverlay({ ownerId: 'owner-b', ...BASE_SYNC, x: 120, intent: 'claim' });
    await vi.waitFor(() => expect(resolveTakeoverB).toBeTypeOf('function'));

    pluginMocks.hideOverlay.mockClear();
    await hideIosPasteOverlay('owner-a');
    expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId: 'owner-a' });
    expect(nativeVisibleOwner).toBeNull();

    nativeVisibleOwner = 'owner-b';
    resolveTakeoverB({ ok: true, visible: true });
    expect(await takeoverPromiseB).toBe(true);
    expect(nativeVisibleOwner).toBe('owner-b');

    // 4. After B succeeds, hiding/unregistering old A emits ZERO hideOverlay calls and leaves B visible
    pluginMocks.hideOverlay.mockClear();
    await hideIosPasteOverlay('owner-a');
    regA2.unregister();
    expect(pluginMocks.hideOverlay).not.toHaveBeenCalled();
    expect(nativeVisibleOwner).toBe('owner-b');

    // 5. Stale claim receipt for B arriving after C took over neither corrupts C nor calls hideOverlay
    let resolveStaleB!: (res: { ok: boolean; visible: boolean }) => void;
    pluginMocks.syncOverlay.mockImplementationOnce(() => new Promise((r) => { resolveStaleB = r; }));
    const staleBP = syncIosPasteOverlay({ ownerId: 'owner-b', ...BASE_SYNC, x: 140, intent: 'claim' });
    await vi.waitFor(() => expect(resolveStaleB).toBeTypeOf('function'));

    expect(await syncIosPasteOverlay({ ownerId: 'owner-c', ...BASE_SYNC, x: 200, intent: 'claim' })).toBe(true);
    expect(nativeVisibleOwner).toBe('owner-c');

    pluginMocks.hideOverlay.mockClear();
    resolveStaleB({ ok: true, visible: true });
    expect(await staleBP).toBe(false);
    expect(pluginMocks.hideOverlay).not.toHaveBeenCalled();
    expect(nativeVisibleOwner).toBe('owner-c');

    // 6. Overlapping takeover where B mounts in Swift (pending JS receipt), A claims and fails visible:false:
    // Both receipt orders (B->A and A->B) MUST settle nativeMountedOwnerId = 'owner-b' so hideIosPasteOverlay('owner-b') revokes it!
    // Use standard mock responses WITHOUT explicit currentOwnerId to also cover mocks that omit currentOwnerId.
    for (const deliveryOrder of ['b-then-a', 'a-then-b'] as const) {
      resetIosPasteControlStateForTests();
      nativeVisibleOwner = null;
      pluginMocks.syncOverlay.mockReset();
      pluginMocks.hideOverlay.mockReset().mockImplementation(async (opts) => {
        const scopedOwner = opts?.ownerId;
        if (!scopedOwner || nativeVisibleOwner === scopedOwner) nativeVisibleOwner = null;
        return { ok: true };
      });
      const rA = registerIosPasteConsumer('owner-a', { onPaste: () => {}, onOwnerChange: () => {} });
      const rB = registerIosPasteConsumer('owner-b', { onPaste: () => {}, onOwnerChange: () => {} });
      expect(await rA.readyPromise).toBe(true);
      expect(await rB.readyPromise).toBe(true);

      pluginMocks.syncOverlay.mockImplementationOnce(async () => {
        nativeVisibleOwner = 'owner-a';
        return { ok: true, visible: true };
      });
      expect(await syncIosPasteOverlay({ ownerId: 'owner-a', ...BASE_SYNC, intent: 'claim' })).toBe(true);
      expect(nativeVisibleOwner).toBe('owner-a');

      let resolveB!: (res: { ok: boolean; visible: boolean }) => void;
      let resolveA!: (res: { ok: boolean; visible: boolean }) => void;
      pluginMocks.syncOverlay.mockImplementationOnce(() => {
        // Swift immediately moves UIKit control to owner-b before JS receipt resolves
        nativeVisibleOwner = 'owner-b';
        return new Promise((r) => { resolveB = r; });
      });
      const pB = syncIosPasteOverlay({ ownerId: 'owner-b', ...BASE_SYNC, x: 100, intent: 'claim' });
      await vi.waitFor(() => expect(resolveB).toBeTypeOf('function'));

      pluginMocks.syncOverlay.mockImplementationOnce(() => {
        // Swift rejects owner-a invalid rect and leaves owner-b mounted in UIKit
        return new Promise((r) => { resolveA = r; });
      });
      const pA = syncIosPasteOverlay({ ownerId: 'owner-a', ...BASE_SYNC, width: 0, intent: 'claim' });
      await vi.waitFor(() => expect(resolveA).toBeTypeOf('function'));

      if (deliveryOrder === 'b-then-a') {
        resolveB({ ok: true, visible: true });
        expect(await pB).toBe(false);
        resolveA({ ok: true, visible: false });
        expect(await pA).toBe(false);
      } else {
        resolveA({ ok: true, visible: false });
        expect(await pA).toBe(false);
        resolveB({ ok: true, visible: true });
        expect(await pB).toBe(false);
      }
      expect(nativeVisibleOwner).toBe('owner-b');

      // Control: A hides/unmounts -> MUST NOT touch native owner-b
      pluginMocks.hideOverlay.mockClear();
      await hideIosPasteOverlay('owner-a');
      expect(pluginMocks.hideOverlay).not.toHaveBeenCalled();
      expect(nativeVisibleOwner).toBe('owner-b');

      // Target: B hides/occludes -> MUST call hideOverlay(owner-b) and clear nativeVisibleOwner
      await hideIosPasteOverlay('owner-b');
      expect(pluginMocks.hideOverlay).toHaveBeenCalledTimes(1);
      expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId: 'owner-b' });
      expect(nativeVisibleOwner).toBeNull();

      rA.unregister();
      rB.unregister();
    }

    // 7. Stale rejected receipt containing currentOwnerId='owner-a' arriving AFTER A unmounted/hid
    // MUST NOT resurrect 'owner-a' or block visible B from auto-acquiring on refresh (both with & without stateVersion).
    for (const includeStateVersion of [true, false]) {
      resetIosPasteControlStateForTests();
      nativeVisibleOwner = null;
      let swiftStateVersion = 0;
      pluginMocks.syncOverlay.mockReset();
      pluginMocks.hideOverlay.mockReset();

      const rA = registerIosPasteConsumer('owner-a', { onPaste: () => {}, onOwnerChange: () => {} });
      const rB = registerIosPasteConsumer('owner-b', { onPaste: () => {}, onOwnerChange: () => {} });
      expect(await rA.readyPromise).toBe(true);
      expect(await rB.readyPromise).toBe(true);

      pluginMocks.syncOverlay.mockImplementationOnce(async () => {
        nativeVisibleOwner = 'owner-a';
        const ver = ++swiftStateVersion;
        return includeStateVersion
          ? { ok: true, visible: true, currentOwnerId: 'owner-a', stateVersion: ver }
          : { ok: true, visible: true, currentOwnerId: 'owner-a' };
      });
      expect(await syncIosPasteOverlay({ ownerId: 'owner-a', ...BASE_SYNC, intent: 'claim' })).toBe(true);
      expect(nativeVisibleOwner).toBe('owner-a');

      let resolveDelayedRejectedB!: (res: {
        ok: boolean;
        visible: boolean;
        currentOwnerId: string | null;
        stateVersion?: number;
      }) => void;
      const delayedBPayload = (() => {
        // Swift rejects invalid B, keeping currentOwnerId='owner-a' at snapshot time
        const ver = ++swiftStateVersion;
        return includeStateVersion
          ? { ok: true, visible: false, currentOwnerId: 'owner-a', stateVersion: ver }
          : { ok: true, visible: false, currentOwnerId: 'owner-a' };
      })();
      pluginMocks.syncOverlay.mockImplementationOnce(() => new Promise((r) => {
        resolveDelayedRejectedB = r;
      }));
      const rejectedBP = syncIosPasteOverlay({ ownerId: 'owner-b', ...BASE_SYNC, width: 0, intent: 'claim' });
      await vi.waitFor(() => expect(resolveDelayedRejectedB).toBeTypeOf('function'));

      // A unmounts / hides cleanly BEFORE B's stale rejected receipt finishes arriving
      pluginMocks.hideOverlay.mockImplementationOnce(async (opts) => {
        const scopedOwner = opts?.ownerId;
        if (!scopedOwner || nativeVisibleOwner === scopedOwner) nativeVisibleOwner = null;
        const ver = ++swiftStateVersion;
        return includeStateVersion
          ? { ok: true, currentOwnerId: nativeVisibleOwner, stateVersion: ver }
          : { ok: true, currentOwnerId: nativeVisibleOwner };
      });
      rA.unregister();
      await vi.waitFor(() => expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId: 'owner-a' }));
      expect(nativeVisibleOwner).toBeNull();

      // Now B's delayed rejected receipt (carrying stale currentOwnerId='owner-a') arrives
      resolveDelayedRejectedB(delayedBPayload);
      expect(await rejectedBP).toBe(false);

      // Unmounted/hidden 'owner-a' MUST NOT block visible B from taking over on refresh
      expect(canSyncIosPasteOverlay('owner-b', 'refresh')).toBe(true);
      pluginMocks.syncOverlay.mockImplementationOnce(async () => {
        nativeVisibleOwner = 'owner-b';
        const ver = ++swiftStateVersion;
        return includeStateVersion
          ? { ok: true, visible: true, currentOwnerId: 'owner-b', stateVersion: ver }
          : { ok: true, visible: true, currentOwnerId: 'owner-b' };
      });
      expect(await syncIosPasteOverlay({ ownerId: 'owner-b', ...BASE_SYNC, x: 100, intent: 'refresh' })).toBe(true);
      expect(nativeVisibleOwner).toBe('owner-b');

      rB.unregister();
    }

    regB.unregister();
    regC.unregister();
  });

  it('subscribes and dispatches nativePaste events and cleans up listener on unsubscribe', async () => {
    setCapacitorEnv({ native: true, platform: 'ios' });
    const received: unknown[] = [];
    const unsubscribe = subscribeIosNativePaste((ev) => received.push(ev), 'composer-1');
    await vi.waitFor(() => expect(pluginMocks.listeners.has('nativePaste')).toBe(true));
    expect(pluginMocks.listeners.has('overlayStateChanged')).toBe(true);

    pluginMocks.listener?.({ ownerId: 'composer-1', scopeEpoch: 1, pasteSeq: 1, kind: 'text', text: 'pasted!' });
    expect(received).toEqual([{ ownerId: 'composer-1', scopeEpoch: 1, pasteSeq: 1, kind: 'text', text: 'pasted!' }]);

    unsubscribe();
    pluginMocks.listener?.({ ownerId: 'composer-1', scopeEpoch: 1, pasteSeq: 2, kind: 'text', text: 'ignored-after-unsub' });
    expect(received).toHaveLength(1);
    expect(pluginMocks.removeListener).toHaveBeenCalledTimes(2);
  });

  it('reconciles native overlayStateChanged lifecycle hides with stateVersion fencing, supports didBecomeActive resync, force bypass, preserveInFlight, and older native binaries', async () => {
    setCapacitorEnv({ native: true, platform: 'ios' });

    const ownerChanges: Array<{ owner: string | null; reason?: string; released?: string }> = [];
    const resyncs: Array<string | undefined> = [];
    const reg = registerIosPasteConsumer('composer-lc', {
      onPaste: () => {},
      onOwnerChange: (owner, meta) => ownerChanges.push({ owner, reason: meta?.reason, released: meta?.releasedOwnerId }),
      onResyncRequested: (reason) => resyncs.push(reason),
    });
    expect(await reg.readyPromise).toBe(true);

    // Confirm owner at stateVersion=5
    pluginMocks.syncOverlay.mockResolvedValueOnce({ ok: true, visible: true, currentOwnerId: 'composer-lc', stateVersion: 5 });
    expect(await syncIosPasteOverlay({ ownerId: 'composer-lc', ...BASE_SYNC, intent: 'claim' })).toBe(true);
    expect(ownerChanges.at(-1)?.owner).toBe('composer-lc');
    // Identical geometry short-circuits without force
    expect(await syncIosPasteOverlay({ ownerId: 'composer-lc', ...BASE_SYNC, intent: 'refresh' })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1);

    // Stale lifecycle hide with stateVersion < 5 MUST be ignored
    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: 4,
      reason: 'willResignActive',
    });
    expect(ownerChanges.at(-1)?.owner).toBe('composer-lc');
    expect(await syncIosPasteOverlay({ ownerId: 'composer-lc', ...BASE_SYNC, intent: 'refresh' })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1);

    // Fresh willResignActive (stateVersion=6) clears confirmedOwnerId + dedupe cache without releasedOwnerId
    // AND suspends ordinary syncs until didBecomeActive!
    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: 6,
      reason: 'willResignActive',
    });
    expect(ownerChanges.at(-1)).toEqual({ owner: null, reason: 'willResignActive', released: undefined });
    expect(canSyncIosPasteOverlay('composer-lc', 'refresh')).toBe(false);
    expect(await syncIosPasteOverlay({ ownerId: 'composer-lc', ...BASE_SYNC, intent: 'refresh' })).toBe(false);
    expect(await syncIosPasteOverlay({ ownerId: 'composer-lc', ...BASE_SYNC, intent: 'claim' })).toBe(false);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1);

    // Late/stray didBecomeActive with stale stateVersion < 6 is ignored and stays suspended
    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: 5,
      reason: 'didBecomeActive',
    });
    expect(canSyncIosPasteOverlay('composer-lc', 'refresh')).toBe(false);
    expect(resyncs).toHaveLength(0);

    // Valid didBecomeActive (stateVersion=6) lifts suspension; next sync with identical geometry DOES call plugin.syncOverlay
    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: 6,
      reason: 'didBecomeActive',
    });
    expect(resyncs).toEqual(['didBecomeActive']);
    expect(canSyncIosPasteOverlay('composer-lc', 'refresh')).toBe(true);
    resyncs.length = 0;

    pluginMocks.syncOverlay.mockResolvedValueOnce({ ok: true, visible: true, currentOwnerId: 'composer-lc', stateVersion: 7 });
    expect(await syncIosPasteOverlay({ ownerId: 'composer-lc', ...BASE_SYNC, intent: 'refresh' })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(2);
    expect(ownerChanges.at(-1)?.owner).toBe('composer-lc');

    // Native suspended:true receipt also pauses ordinary syncs until didBecomeActive, while stale suspended receipt is ignored
    pluginMocks.syncOverlay.mockResolvedValueOnce({ ok: true, visible: false, suspended: true, currentOwnerId: null, stateVersion: 8 });
    expect(await syncIosPasteOverlay({ ownerId: 'composer-lc', ...BASE_SYNC, intent: 'refresh', force: true })).toBe(false);
    expect(canSyncIosPasteOverlay('composer-lc', 'refresh')).toBe(false);
    expect(await syncIosPasteOverlay({ ownerId: 'composer-lc', ...BASE_SYNC, intent: 'refresh' })).toBe(false);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(3);

    // Resume via didBecomeActive (stateVersion=9), verify stale suspended receipt cannot re-suspend
    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: 9,
      reason: 'didBecomeActive',
    });
    expect(canSyncIosPasteOverlay('composer-lc', 'refresh')).toBe(true);
    expect(resyncs).toEqual(['didBecomeActive']);
    pluginMocks.syncOverlay.mockResolvedValueOnce({ ok: true, visible: true, currentOwnerId: 'composer-lc', stateVersion: 10 });
    expect(await syncIosPasteOverlay({ ownerId: 'composer-lc', ...BASE_SYNC, intent: 'refresh', force: true })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(4);
    resyncs.length = 0;

    // Stale didBecomeActive (stateVersion < 10) is ignored and triggers NO resync
    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: 6,
      reason: 'didBecomeActive',
    });
    expect(resyncs).toHaveLength(0);
    expect(ownerChanges.at(-1)?.owner).toBe('composer-lc');

    // Current didBecomeActive with currentOwnerId=null clears stale state and requests resync
    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: 10,
      reason: 'didBecomeActive',
    });
    expect(resyncs).toEqual(['didBecomeActive']);
    expect(ownerChanges.at(-1)?.owner).toBeNull();

    // force: true bypasses dedupe cache even while confirmed, and strips force/intent from bridge payload
    pluginMocks.syncOverlay.mockResolvedValueOnce({ ok: true, visible: true, currentOwnerId: 'composer-lc', stateVersion: 11 });
    expect(await syncIosPasteOverlay({ ownerId: 'composer-lc', ...BASE_SYNC, intent: 'refresh', force: true })).toBe(true);
    pluginMocks.syncOverlay.mockResolvedValueOnce({ ok: true, visible: true, currentOwnerId: 'composer-lc', stateVersion: 12 });
    expect(await syncIosPasteOverlay({ ownerId: 'composer-lc', ...BASE_SYNC, intent: 'refresh', force: true })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(6);
    const lastBridgeArg = pluginMocks.syncOverlay.mock.calls.at(-1)?.[0] ?? {};
    expect('force' in lastBridgeArg).toBe(false);
    expect('intent' in lastBridgeArg).toBe(false);

    // preserveInFlight forwards option and does NOT emit releasedOwnerId
    pluginMocks.hideOverlay.mockResolvedValueOnce({ ok: true, currentOwnerId: null, stateVersion: 13 });
    await hideIosPasteOverlay('composer-lc', { preserveInFlight: true });
    expect(pluginMocks.hideOverlay).toHaveBeenCalledWith({ ownerId: 'composer-lc', preserveInFlight: true });
    expect(ownerChanges.at(-1)).toEqual({ owner: null, reason: undefined, released: undefined });

    reg.unregister();

    // Backwards compatibility: if overlayStateChanged listener throws/unsupported, nativePaste still works
    resetIosPasteControlStateForTests();
    pluginMocks.listeners.clear();
    pluginMocks.addListener.mockImplementation(async (event: string) => {
      if (event === 'overlayStateChanged') throw new Error('event_not_supported');
    });
    const receivedCompat: unknown[] = [];
    const compatReg = registerIosPasteConsumer('composer-old', {
      onPaste: (ev) => receivedCompat.push(ev),
      onOwnerChange: () => {},
    });
    expect(await compatReg.readyPromise).toBe(true);
    pluginMocks.listeners.get('nativePaste')?.({
      ownerId: 'composer-old',
      scopeEpoch: 1,
      pasteSeq: 1,
      kind: 'text',
      text: 'legacy-ok',
    });
    expect(receivedCompat).toHaveLength(1);
    compatReg.unregister();
  });

  it('restores the previously focused eligible owner on willResignActive -> didBecomeActive and falls back when ineligible', async () => {
    setCapacitorEnv({ native: true, platform: 'ios' });
    let ver = 0;
    pluginMocks.syncOverlay.mockImplementation(async (opts) => ({
      ok: true,
      visible: true,
      currentOwnerId: String(opts.ownerId),
      stateVersion: ++ver,
    }));
    pluginMocks.hideOverlay.mockImplementation(async () => ({
      ok: true,
      currentOwnerId: null,
      stateVersion: ++ver,
    }));

    const eventsA: Array<{ owner: string | null; released?: string }> = [];
    const eventsB: Array<{ owner: string | null; released?: string }> = [];
    const regA = registerIosPasteConsumer('owner-first', {
      onPaste: () => {},
      onOwnerChange: (owner, meta) => eventsA.push({ owner, released: meta?.releasedOwnerId }),
    });
    const regB = registerIosPasteConsumer('owner-second', {
      onPaste: () => {},
      onOwnerChange: (owner, meta) => eventsB.push({ owner, released: meta?.releasedOwnerId }),
    });
    expect(await regA.readyPromise).toBe(true);
    expect(await regB.readyPromise).toBe(true);

    // Later-registered owner explicitly claims ownership
    expect(await syncIosPasteOverlay({ ownerId: 'owner-second', ...BASE_SYNC, x: 200, intent: 'claim' })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1);

    // willResignActive suspends and clears confirmed owner while remembering preferredResumeOwnerId='owner-second'
    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: ++ver,
      reason: 'willResignActive',
    });
    expect(canSyncIosPasteOverlay('owner-first', 'refresh')).toBe(false);
    expect(canSyncIosPasteOverlay('owner-second', 'refresh')).toBe(false);

    // didBecomeActive lifts suspension; non-preempting refresh from earlier-registered owner MUST be blocked!
    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: ++ver,
      reason: 'didBecomeActive',
    });
    expect(canSyncIosPasteOverlay('owner-first', 'refresh')).toBe(false);
    expect(canSyncIosPasteOverlay('owner-second', 'refresh')).toBe(true);

    expect(await syncIosPasteOverlay({ ownerId: 'owner-first', ...BASE_SYNC, x: 50, intent: 'refresh', force: true })).toBe(false);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(1);

    // Previously owning 'owner-second' restores cleanly!
    expect(await syncIosPasteOverlay({ ownerId: 'owner-second', ...BASE_SYNC, x: 200, intent: 'refresh', force: true })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(2);
    expect(pluginMocks.syncOverlay.mock.calls.at(-1)?.[0]?.ownerId).toBe('owner-second');

    // Fallback: if 'owner-second' becomes ineligible after resign (calls hideIosPasteOverlay), preferred owner clears
    // and broadcasts releasedOwnerId so 'owner-first' can acquire on resume!
    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: ++ver,
      reason: 'willResignActive',
    });
    await hideIosPasteOverlay('owner-second');
    expect(eventsA.at(-1)?.released).toBe('owner-second');

    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: ++ver,
      reason: 'didBecomeActive',
    });
    expect(canSyncIosPasteOverlay('owner-first', 'refresh')).toBe(true);
    expect(await syncIosPasteOverlay({ ownerId: 'owner-first', ...BASE_SYNC, x: 50, intent: 'refresh', force: true })).toBe(true);
    expect(pluginMocks.syncOverlay.mock.calls.at(-1)?.[0]?.ownerId).toBe('owner-first');

    regA.unregister();
    regB.unregister();
  });

  it('recovers after all consumers unmount during suspension and missed didBecomeActive, while still locking on active suspended probe and ignoring stale suspend receipts', async () => {
    setCapacitorEnv({ native: true, platform: 'ios' });
    let ver = 0;
    pluginMocks.syncOverlay.mockImplementation(async (opts) => ({
      ok: true,
      visible: true,
      currentOwnerId: String(opts.ownerId),
      stateVersion: ++ver,
    }));
    pluginMocks.hideOverlay.mockImplementation(async () => ({
      ok: true,
      currentOwnerId: null,
      stateVersion: ++ver,
    }));

    // 1. Consumer A confirms, then receives didEnterBackground (nativeLifecycleSuspended = true)
    const regA = registerIosPasteConsumer('owner-old', {
      onPaste: () => {},
      onOwnerChange: () => {},
    });
    expect(await regA.readyPromise).toBe(true);
    expect(await syncIosPasteOverlay({ ownerId: 'owner-old', ...BASE_SYNC, intent: 'claim' })).toBe(true);

    // Start an in-flight sync from old consumer that will later resolve with stale suspended: true
    let resolveStaleSuspend!: (val: { ok: boolean; visible: boolean; suspended: boolean; currentOwnerId: null }) => void;
    pluginMocks.syncOverlay.mockImplementationOnce(() => new Promise((r) => { resolveStaleSuspend = r; }));
    const staleOldSync = syncIosPasteOverlay({ ownerId: 'owner-old', ...BASE_SYNC, x: 120, intent: 'claim' });
    await vi.waitFor(() => expect(resolveStaleSuspend).toBeTypeOf('function'));

    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: ++ver,
      reason: 'didEnterBackground',
    });
    expect(canSyncIosPasteOverlay('owner-old', 'refresh')).toBe(false);

    // 2. Last consumer unmounts during suspension (tears down state listener); didBecomeActive fires during the gap (missed!)
    regA.unregister();

    // 3. New consumer registers after returning to foreground -> allowed to probe native Swift!
    const regB = registerIosPasteConsumer('owner-new', {
      onPaste: () => {},
      onOwnerChange: () => {},
    });
    expect(await regB.readyPromise).toBe(true);
    expect(canSyncIosPasteOverlay('owner-new', 'refresh')).toBe(true);

    // Old consumer's stale suspended:true receipt (no stateVersion) MUST NOT re-lock new subscription
    resolveStaleSuspend({ ok: true, visible: false, suspended: true, currentOwnerId: null });
    expect(await staleOldSync).toBe(false);
    expect(canSyncIosPasteOverlay('owner-new', 'refresh')).toBe(true);

    // Force refresh mounts cleanly when native reports active
    const syncCallsBeforeNew = pluginMocks.syncOverlay.mock.calls.length;
    expect(await syncIosPasteOverlay({ ownerId: 'owner-new', ...BASE_SYNC, intent: 'refresh', force: true })).toBe(true);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(syncCallsBeforeNew + 1);

    // 4. If native IS still in background when new consumer probes, Swift replies suspended:true and locks JS again
    regB.unregister();
    const regC = registerIosPasteConsumer('owner-still-bg', {
      onPaste: () => {},
      onOwnerChange: () => {},
    });
    expect(await regC.readyPromise).toBe(true);
    pluginMocks.syncOverlay.mockResolvedValueOnce({
      ok: true,
      visible: false,
      suspended: true,
      currentOwnerId: null,
      stateVersion: ++ver,
    });
    expect(await syncIosPasteOverlay({ ownerId: 'owner-still-bg', ...BASE_SYNC, intent: 'refresh', force: true })).toBe(false);
    expect(canSyncIosPasteOverlay('owner-still-bg', 'refresh')).toBe(false);
    const syncCallsWhileBg = pluginMocks.syncOverlay.mock.calls.length;
    expect(await syncIosPasteOverlay({ ownerId: 'owner-still-bg', ...BASE_SYNC, intent: 'refresh' })).toBe(false);
    expect(pluginMocks.syncOverlay).toHaveBeenCalledTimes(syncCallsWhileBg);

    // Resume lifts suspension again
    pluginMocks.listeners.get('overlayStateChanged')?.({
      currentOwnerId: null,
      stateVersion: ++ver,
      reason: 'didBecomeActive',
    });
    expect(canSyncIosPasteOverlay('owner-still-bg', 'refresh')).toBe(true);
    regC.unregister();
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

    elemSpy.mockImplementation(() => modal);
    expect(isElementTopmostForPasteOverlay(btn).visible).toBe(false);

    let call = 0;
    elemSpy.mockImplementation(() => {
      call += 1;
      return call === 5 ? modal : btn;
    });
    expect(isElementTopmostForPasteOverlay(btn).visible).toBe(false);

    elemSpy.mockImplementation(() => btn);
    btn.disabled = true;
    expect(isElementTopmostForPasteOverlay(btn).visible).toBe(false);
    btn.disabled = false;

    btn.style.display = 'none';
    expect(isElementTopmostForPasteOverlay(btn).visible).toBe(false);
  });

  it('normalizes rect and viewport hit-testing under CSS zoom (0.95 / 0.85 / 1.25) across WebKit rect modes', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 430 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 932 });

    const btn = document.createElement('button');
    document.body.appendChild(btn);
    Object.defineProperty(btn, 'offsetWidth', { configurable: true, value: 28 });
    Object.defineProperty(btn, 'offsetHeight', { configurable: true, value: 28 });

    // Mode 1: Modern WebKit/Blink where getBoundingClientRect() is already scaled by zoom (e.g. 0.85)
    document.documentElement.style.zoom = '0.85';
    document.documentElement.style.setProperty('--imcodes-ui-zoom', '0.85');
    btn.getBoundingClientRect = () => new DOMRect(385.8, 884.4, 23.8, 23.8);
    const hitPoints1: Array<[number, number]> = [];
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: (px: number, py: number) => {
        hitPoints1.push([px, py]);
        return btn;
      },
    });
    const resScaled = isElementTopmostForPasteOverlay(btn);
    expect(resScaled.visible).toBe(true);
    expect(resScaled.rect?.left).toBeCloseTo(385.8, 2);
    expect(resScaled.rect?.width).toBeCloseTo(23.8, 2);
    expect(hitPoints1[0]?.[0]).toBeCloseTo(385.8 + 11.9, 2);
    expect(hitPoints1[0]?.[1]).toBeCloseTo(884.4 + 11.9, 2);

    // Mode 2: Unscaled getBoundingClientRect() under zoom=0.95 (offsetWidth === rect.width -> scale by 0.95)
    document.documentElement.style.zoom = '0.95';
    document.documentElement.style.setProperty('--imcodes-ui-zoom', '0.95');
    btn.getBoundingClientRect = () => new DOMRect(380, 880, 28, 28);
    const hitPoints2: Array<[number, number]> = [];
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: (px: number, py: number) => {
        hitPoints2.push([px, py]);
        return btn;
      },
    });
    const resUnscaled = isElementTopmostForPasteOverlay(btn);
    expect(resUnscaled.visible).toBe(true);
    expect(resUnscaled.rect?.left).toBeCloseTo(380 * 0.95, 2);
    expect(resUnscaled.rect?.top).toBeCloseTo(880 * 0.95, 2);
    expect(resUnscaled.rect?.width).toBeCloseTo(28 * 0.95, 2);
    expect(resUnscaled.rect?.height).toBeCloseTo(28 * 0.95, 2);
    expect(hitPoints2[0]?.[0]).toBeCloseTo((380 + 14) * 0.95, 2);
    expect(hitPoints2[0]?.[1]).toBeCloseTo((880 + 14) * 0.95, 2);
  });
});
