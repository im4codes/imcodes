import { Capacitor, registerPlugin } from '@capacitor/core';

export const NATIVE_QR_SCANNER_PLUGIN_NAME = 'NativeQrScanner' as const;

export interface NativeQrScanOptions {
  title?: string;
  fallbackLabel?: string;
  cancelLabel?: string;
  torchLabel?: string;
  hint?: string;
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
}

const NativeQrScanner = registerPlugin<NativeQrScannerPlugin>(NATIVE_QR_SCANNER_PLUGIN_NAME);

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

export async function scanNativeQr(options?: NativeQrScanOptions): Promise<NativeQrScanResult> {
  if (!isNativeQrScannerAvailable()) {
    return { status: 'unavailable' };
  }
  try {
    const support = await NativeQrScanner.isSupported();
    if (!support?.supported) {
      return { status: 'unavailable' };
    }
    const res = await NativeQrScanner.scan(options);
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
    return { status: 'unavailable' };
  }
}

export default NativeQrScanner;
