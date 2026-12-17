import { Capacitor, registerPlugin } from '@capacitor/core';

export const NATIVE_QR_SCANNER_PLUGIN_NAME = 'NativeQrScanner' as const;

export interface NativeQrScanOptions {
  requestId?: string;
  title?: string;
  fallbackLabel?: string;
  cancelLabel?: string;
  torchLabel?: string;
  hint?: string;
}

export interface NativeQrScanCallOptions extends NativeQrScanOptions {
  signal?: AbortSignal;
}

export type NativeQrScanResult =
  | { status: 'scanned'; value: string }
  | { status: 'cancelled' }
  | { status: 'fallback' }
  | { status: 'denied' }
  | { status: 'unavailable' };

export interface NativeQrScannerPlugin {
  isSupported(): Promise<{ supported: boolean }>;
  scan(options?: NativeQrScanOptions): Promise<NativeQrScanResult>;
  cancel?(options?: { requestId?: string }): Promise<void>;
}

const NativeQrScanner = registerPlugin<NativeQrScannerPlugin>(NATIVE_QR_SCANNER_PLUGIN_NAME);

let nextNativeRequestSeq = 0;

function createNativeRequestId(): string {
  nextNativeRequestSeq += 1;
  return `nqr_${Date.now()}_${nextNativeRequestSeq}`;
}

interface GlobalCapacitorLike {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
}

function getCapacitorBridge(): GlobalCapacitorLike | undefined {
  const globalCap = (globalThis as { Capacitor?: GlobalCapacitorLike }).Capacitor;
  if (globalCap && typeof globalCap.isNativePlatform === 'function') {
    return globalCap;
  }
  return Capacitor;
}

export function isNativeQrScannerAvailable(): boolean {
  try {
    const cap = getCapacitorBridge();
    if (!cap) return false;
    if (cap.isNativePlatform?.() !== true) return false;
    if (cap.getPlatform?.() !== 'ios') return false;
    return cap.isPluginAvailable?.(NATIVE_QR_SCANNER_PLUGIN_NAME) === true;
  } catch {
    return false;
  }
}

export async function cancelNativeQr(requestId?: string): Promise<void> {
  if (!isNativeQrScannerAvailable()) return;
  try {
    await NativeQrScanner.cancel?.(requestId ? { requestId } : {});
  } catch {
    // Best-effort cancellation (older native plugin builds without cancel() degrade safely).
  }
}

export async function scanNativeQr(options?: NativeQrScanCallOptions): Promise<NativeQrScanResult> {
  if (!isNativeQrScannerAvailable()) {
    return { status: 'unavailable' };
  }
  const { signal, requestId: explicitRequestId, ...pluginOptions } = options ?? {};
  const requestId = explicitRequestId?.trim() || createNativeRequestId();
  if (signal?.aborted) {
    return { status: 'cancelled' };
  }
  let scanStarted = false;
  const onAbort = () => {
    if (scanStarted) {
      void cancelNativeQr(requestId);
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const support = await NativeQrScanner.isSupported();
    if (signal?.aborted) {
      return { status: 'cancelled' };
    }
    if (!support?.supported) {
      return { status: 'unavailable' };
    }
    scanStarted = true;
    const res = await NativeQrScanner.scan({ ...pluginOptions, requestId });
    if (signal?.aborted) {
      return { status: 'cancelled' };
    }
    if (!res || typeof res.status !== 'string') {
      return { status: 'unavailable' };
    }
    if (res.status === 'scanned') {
      const value = typeof res.value === 'string' ? res.value.trim() : '';
      return value ? { status: 'scanned', value } : { status: 'unavailable' };
    }
    if (res.status === 'cancelled' || res.status === 'fallback' || res.status === 'denied') {
      return { status: res.status };
    }
    return { status: 'unavailable' };
  } catch {
    if (signal?.aborted) {
      return { status: 'cancelled' };
    }
    return { status: 'unavailable' };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

export default NativeQrScanner;
