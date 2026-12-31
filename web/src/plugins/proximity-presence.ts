import { Capacitor, registerPlugin } from '@capacitor/core';
import type { ParsedProximityPairPayload } from '@shared/proximity-unlock-proof.js';

export const PROXIMITY_PRESENCE_PLUGIN_NAME = 'ProximityPresence' as const;

export interface ProximityPairingSummary {
  pcId: string;
  pcName: string;
  createdAtMs: number;
}

export type ProximityBluetoothState =
  | 'powered_on'
  | 'powered_off'
  | 'unauthorized'
  | 'unsupported'
  | 'resetting'
  | 'unknown';

export interface ProximityPresenceStatus {
  supported: boolean;
  platform: 'ios' | 'android' | 'web';
  enabled: boolean;
  advertising: boolean;
  bluetoothState: ProximityBluetoothState;
  pairings: ProximityPairingSummary[];
}

export interface ProximityPresencePlugin {
  getStatus(): Promise<ProximityPresenceStatus>;
  setEnabled(options: { enabled: boolean }): Promise<ProximityPresenceStatus>;
  savePairing(options: {
    pcId: string;
    pcName: string;
    secretBase64Url: string;
  }): Promise<ProximityPresenceStatus>;
  listPairings(): Promise<{ pairings: ProximityPairingSummary[] }>;
  removePairing(options: { pcId: string }): Promise<ProximityPresenceStatus>;
}

const ProximityPresence = registerPlugin<ProximityPresencePlugin>(PROXIMITY_PRESENCE_PLUGIN_NAME);
const _statusListeners = new Set<(status: ProximityPresenceStatus) => void>();

export function subscribeProximityPresenceStatus(
  listener: (status: ProximityPresenceStatus) => void,
): () => void {
  _statusListeners.add(listener);
  return () => {
    _statusListeners.delete(listener);
  };
}

function notifyProximityPresenceStatus(status: ProximityPresenceStatus): void {
  for (const listener of [..._statusListeners]) {
    try {
      listener(status);
    } catch {
      // Isolate subscriber errors so callers always receive the plugin result.
    }
  }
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

export function isProximityPresenceAvailable(): boolean {
  try {
    const cap = getCapacitorBridge();
    if (!cap || cap.isNativePlatform?.() !== true) return false;
    const plat = cap.getPlatform?.();
    if (plat !== 'ios' && plat !== 'android') return false;
    return cap.isPluginAvailable?.(PROXIMITY_PRESENCE_PLUGIN_NAME) === true;
  } catch {
    return false;
  }
}

export function getEmptyProximityPresenceStatus(): ProximityPresenceStatus {
  return {
    supported: false,
    platform: 'web',
    enabled: false,
    advertising: false,
    bluetoothState: 'unsupported',
    pairings: [],
  };
}

export async function getProximityPresenceStatus(): Promise<ProximityPresenceStatus> {
  if (!isProximityPresenceAvailable()) return getEmptyProximityPresenceStatus();
  try {
    return await ProximityPresence.getStatus();
  } catch {
    return getEmptyProximityPresenceStatus();
  }
}

export async function setProximityPresenceEnabled(enabled: boolean): Promise<ProximityPresenceStatus | null> {
  if (!isProximityPresenceAvailable()) return null;
  try {
    const status = await ProximityPresence.setEnabled({ enabled: Boolean(enabled) });
    notifyProximityPresenceStatus(status);
    return status;
  } catch {
    return null;
  }
}

export async function saveProximityPairing(
  payload: ParsedProximityPairPayload,
): Promise<{ ok: true; status: ProximityPresenceStatus } | { ok: false; error: string }> {
  if (!isProximityPresenceAvailable()) {
    return { ok: false, error: 'unsupported_platform' };
  }
  try {
    const status = await ProximityPresence.savePairing({
      pcId: payload.pcId,
      pcName: payload.pcName,
      secretBase64Url: payload.secretBase64Url,
    });
    notifyProximityPresenceStatus(status);
    return { ok: true, status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'save_failed' };
  }
}

export async function removeProximityPairing(pcId: string): Promise<ProximityPresenceStatus | null> {
  if (!isProximityPresenceAvailable()) return null;
  try {
    const status = await ProximityPresence.removePairing({ pcId });
    notifyProximityPresenceStatus(status);
    return status;
  } catch {
    return null;
  }
}

export default ProximityPresence;
