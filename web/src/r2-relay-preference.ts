import { FILE_RELAY_MODE, R2_RELAY_PREFERENCE_KEY, type FileRelayMode } from '@shared/r2-relay.js';

function resolveRelayOriginKey(explicitRelayOrigin?: string | null): string {
  const raw = typeof explicitRelayOrigin === 'string' && explicitRelayOrigin.trim()
    ? explicitRelayOrigin.trim().replace(/\/+$/, '')
    : (typeof globalThis !== 'undefined' && (globalThis as { location?: { origin?: string } }).location?.origin
        ? (globalThis as { location?: { origin?: string } }).location!.origin!
        : '');
  if (!raw) return '';
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

function fileRelayModeStorageKey(userId: string, relayOrigin?: string | null): string {
  const origin = resolveRelayOriginKey(relayOrigin);
  return origin
    ? `${R2_RELAY_PREFERENCE_KEY}:${encodeURIComponent(origin)}:${encodeURIComponent(userId)}`
    : `${R2_RELAY_PREFERENCE_KEY}:${userId}`;
}

export function readFileRelayMode(userId: string | null, relayOrigin?: string | null): FileRelayMode {
  if (!userId) return FILE_RELAY_MODE.DIRECT;
  try {
    return localStorage.getItem(fileRelayModeStorageKey(userId, relayOrigin)) === FILE_RELAY_MODE.R2
      ? FILE_RELAY_MODE.R2
      : FILE_RELAY_MODE.DIRECT;
  } catch { return FILE_RELAY_MODE.DIRECT; }
}
export function saveFileRelayMode(userId: string | null, mode: FileRelayMode, relayOrigin?: string | null): void {
  if (!userId) return;
  try { localStorage.setItem(fileRelayModeStorageKey(userId, relayOrigin), mode); } catch { /* ignore */ }
  notifyR2RelayState();
}

let currentUserId: string | null = null;
let serverR2RelayEnabled = false;
let serverHttpFileRelayEnabled = true;
const listeners = new Set<() => void>();

function notifyR2RelayState(): void {
  for (const listener of listeners) listener();
}

export function setFileRelayUser(userId: string | null): void {
  if (currentUserId === userId) return;
  currentUserId = userId;
  notifyR2RelayState();
}
export function getFileRelayUser(): string | null { return currentUserId; }
export function setServerR2RelayEnabled(enabled: boolean): void {
  const next = enabled === true;
  if (serverR2RelayEnabled === next) return;
  serverR2RelayEnabled = next;
  notifyR2RelayState();
}
export function isServerR2RelayEnabled(): boolean { return serverR2RelayEnabled; }
export function setServerHttpFileRelayEnabled(enabled: boolean): void {
  const next = enabled !== false;
  if (serverHttpFileRelayEnabled === next) return;
  serverHttpFileRelayEnabled = next;
  notifyR2RelayState();
}
export function isServerHttpFileRelayEnabled(): boolean { return serverHttpFileRelayEnabled; }
export function subscribeR2RelayState(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function isFileRelaySelected(): boolean {
  return serverR2RelayEnabled && readFileRelayMode(currentUserId) === FILE_RELAY_MODE.R2;
}

const R2_SERVER_UPLOAD_DEFAULT_KEY_PREFIX = 'imcodes:r2-upload-default:';

function serverDefaultUploadTransportKey(userId: string, serverId: string, relayOrigin?: string | null): string {
  const origin = resolveRelayOriginKey(relayOrigin);
  return origin
    ? `${R2_SERVER_UPLOAD_DEFAULT_KEY_PREFIX}${encodeURIComponent(origin)}:${encodeURIComponent(userId)}:${encodeURIComponent(serverId)}`
    : `${R2_SERVER_UPLOAD_DEFAULT_KEY_PREFIX}${encodeURIComponent(userId)}:${encodeURIComponent(serverId)}`;
}

export function readServerDefaultUploadTransport(
  userId: string | null,
  serverId: string | null,
  relayOrigin?: string | null,
): FileRelayMode | null {
  if (!userId || !serverId) return null;
  try {
    const raw = localStorage.getItem(serverDefaultUploadTransportKey(userId, serverId, relayOrigin));
    if (raw === FILE_RELAY_MODE.DIRECT || raw === FILE_RELAY_MODE.R2) return raw;
    return null;
  } catch {
    return null;
  }
}

export function saveServerDefaultUploadTransport(
  userId: string | null,
  serverId: string | null,
  mode: FileRelayMode | null,
  relayOrigin?: string | null,
): void {
  if (!userId || !serverId) return;
  try {
    const key = serverDefaultUploadTransportKey(userId, serverId, relayOrigin);
    if (mode === null) {
      localStorage.removeItem(key);
    } else if (mode === FILE_RELAY_MODE.DIRECT || mode === FILE_RELAY_MODE.R2) {
      localStorage.setItem(key, mode);
    }
  } catch { /* ignore */ }
  notifyR2RelayState();
}

export function getCurrentServerDefaultUploadTransport(serverId: string | null, relayOrigin?: string | null): FileRelayMode | null {
  return readServerDefaultUploadTransport(currentUserId, serverId, relayOrigin);
}
