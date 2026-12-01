/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyToClipboard, copyToClipboardWhenReady } from '../src/util/clipboard.js';
import { installClipboardStub, removeClipboardStub } from './support/clipboard-stub.js';

/**
 * Copying text that has to be fetched first.
 *
 * The rule these tests encode is iOS Safari's: a page may write to the
 * clipboard only while the user's tap still counts as a transient activation,
 * and awaiting a network request spends it. So the clipboard has to be engaged
 * with the *promise*, synchronously, and the browser holds the slot open.
 *
 * The stub's `activationExpired` mode is the whole point: it accepts a write
 * issued inside the gesture and refuses one issued after the fetch resolved,
 * which is exactly what an iPhone does and what desktop Chrome does not.
 */

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(err: Error): void } {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

afterEach(() => {
  removeClipboardStub();
  Reflect.deleteProperty(globalThis as object, '__IMCODES_PC_APP__');
  vi.restoreAllMocks();
});

describe('copyToClipboardWhenReady', () => {
  it('engages the clipboard before the text exists', async () => {
    // The ordering IS the fix. Asserted directly, because a test that only
    // checks the text arrived would pass on the broken version too -- on
    // desktop, where the late write is permitted.
    const api = installClipboardStub({ activationExpired: true });
    const pending = deferred<string>();
    const onSuccess = vi.fn();

    copyToClipboardWhenReady(pending.promise, onSuccess, vi.fn());
    expect(api.write, 'called inside the gesture, not after').toHaveBeenCalledTimes(1);

    api.endGesture();
    pending.resolve('curl -fsSL https://example.test/install | sh');
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(api.written).toEqual(['curl -fsSL https://example.test/install | sh']);
  });

  it('is what makes an iPhone work where the old order failed', async () => {
    // The old code: await the mint, then write. Simulated here by ending the
    // gesture before the write, which is precisely what iOS refuses.
    const api = installClipboardStub({ activationExpired: true });
    const text = await Promise.resolve('minted-command');
    api.endGesture();

    await expect(navigator.clipboard.writeText(text)).rejects.toThrow('NotAllowedError');
    expect(api.lateWrites, 'the write iOS threw away').toEqual(['minted-command']);
    expect(api.written, 'nothing reached the clipboard').toEqual([]);
  });

  it('copies once the text arrives when the browser has no ClipboardItem', async () => {
    // Older Android WebViews and Firefox before 127. The late write is fine
    // there, so the fallback is not a downgrade for them.
    const api = installClipboardStub({ activationExpired: false });
    Reflect.deleteProperty(globalThis as object, 'ClipboardItem');
    const pending = deferred<string>();
    const onSuccess = vi.fn();

    copyToClipboardWhenReady(pending.promise, onSuccess, vi.fn());
    pending.resolve('fallback-command');
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(api.written).toEqual(['fallback-command']);
    expect(api.write).not.toHaveBeenCalled();
  });

  it('falls back to a plain write when the promise form is refused', async () => {
    // A browser that has ClipboardItem but rejects `write`. It must still copy
    // rather than report a permission problem.
    const api = installClipboardStub({ activationExpired: false });
    api.write.mockRejectedValueOnce(new Error('DataError'));
    const onSuccess = vi.fn();
    const onFailure = vi.fn();

    copyToClipboardWhenReady(Promise.resolve('recovered'), onSuccess, onFailure);
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(onFailure).not.toHaveBeenCalled();
    expect(api.written).toEqual(['recovered']);
  });

  it('reports failure, not success, when the text never arrives', async () => {
    // A failed mint is not a clipboard problem, and the caller needs to be
    // able to tell the difference -- telling someone to check permissions they
    // have is the bug this whole change is about.
    installClipboardStub({ activationExpired: false });
    const onSuccess = vi.fn();
    const onFailure = vi.fn();
    const pending = deferred<string>();

    copyToClipboardWhenReady(pending.promise, onSuccess, onFailure);
    pending.reject(new Error('mint_failed'));
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalled());
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('does not overwrite the clipboard when pending resolves empty (even with ClipboardItem)', async () => {
    const api = installClipboardStub({ activationExpired: true });
    const onSuccess = vi.fn();
    const onFailure = vi.fn();
    const pending = deferred<string>();

    copyToClipboardWhenReady(pending.promise, onSuccess, onFailure);
    api.endGesture();
    pending.resolve('');
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalled());
    expect(onSuccess).not.toHaveBeenCalled();
    expect(api.written).toEqual([]);
    expect(api.lateWrites).toEqual([]);
  });

  it('does not leak an unhandled rejection when ClipboardItem constructor throws for empty text', async () => {
    const api = installClipboardStub({ activationExpired: false });
    class ThrowingClipboardItem {
      constructor() {
        throw new Error('promise values unsupported');
      }
    }
    vi.stubGlobal('ClipboardItem', ThrowingClipboardItem);

    let unhandled = 0;
    const onUnhandled = () => { unhandled += 1; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const onSuccess = vi.fn();
      const onFailure = vi.fn();
      copyToClipboardWhenReady(Promise.resolve(''), onSuccess, onFailure);
      await vi.waitFor(() => expect(onFailure).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(onSuccess).not.toHaveBeenCalled();
      expect(api.written).toEqual([]);
      expect(unhandled).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('does not leak an unhandled rejection when clipboard.write rejects before consuming Blob promise for empty text', async () => {
    const api = installClipboardStub({ activationExpired: false });
    api.write.mockRejectedValueOnce(new Error('DataError'));

    let unhandled = 0;
    const onUnhandled = () => { unhandled += 1; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const onSuccess = vi.fn();
      const onFailure = vi.fn();
      copyToClipboardWhenReady(Promise.resolve(''), onSuccess, onFailure);
      await vi.waitFor(() => expect(onFailure).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(onSuccess).not.toHaveBeenCalled();
      expect(api.written).toEqual([]);
      expect(unhandled).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('PC App native clipboard bridge integration', () => {
  it('copyToClipboard prefers __IMCODES_PC_APP__.clipboard.writeText and falls back cleanly on false/rejection', async () => {
    const pcWrite = vi.fn(async () => true);
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      clipboard: { writeText: pcWrite },
    };
    const api = installClipboardStub({ activationExpired: true });
    api.endGesture();

    const ok1 = vi.fn();
    const fail1 = vi.fn();
    copyToClipboard('pc-app text', ok1, fail1);
    await vi.waitFor(() => expect(ok1).toHaveBeenCalledTimes(1));
    expect(pcWrite).toHaveBeenCalledWith('pc-app text');
    expect(api.written).toEqual([]);
    expect(fail1).not.toHaveBeenCalled();

    // Empty text never reaches PC App bridge.
    const okEmpty = vi.fn();
    const failEmpty = vi.fn();
    copyToClipboard('', okEmpty, failEmpty);
    expect(failEmpty).toHaveBeenCalledTimes(1);
    expect(okEmpty).not.toHaveBeenCalled();
    expect(pcWrite).toHaveBeenCalledTimes(1);

    // Fallback when native bridge rejects and browser clipboard is permitted.
    const activeApi = installClipboardStub({ activationExpired: false });
    pcWrite.mockRejectedValueOnce(new Error('ipc failed'));
    const okFallback = vi.fn();
    copyToClipboard('browser fallback', okFallback, vi.fn());
    await vi.waitFor(() => expect(okFallback).toHaveBeenCalledTimes(1));
    expect(activeApi.written).toEqual(['browser fallback']);
  });

  it('copyToClipboardWhenReady writes resolved text via PC App bridge without requiring ClipboardItem or transient activation', async () => {
    const pcWrite = vi.fn(async () => true);
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      clipboard: { writeText: pcWrite },
    };
    const api = installClipboardStub({ activationExpired: true });
    Reflect.deleteProperty(globalThis as object, 'ClipboardItem');
    const pending = deferred<string>();
    const onSuccess = vi.fn();
    const onFailure = vi.fn();

    copyToClipboardWhenReady(pending.promise, onSuccess, onFailure);
    api.endGesture();
    pending.resolve('from linux selection');
    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(pcWrite).toHaveBeenCalledWith('from linux selection');
    expect(onFailure).not.toHaveBeenCalled();
    expect(api.lateWrites).toEqual([]);
  });
});
