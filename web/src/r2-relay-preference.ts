import { FILE_RELAY_MODE, R2_RELAY_PREFERENCE_KEY, type FileRelayMode } from '@shared/r2-relay.js';
export function readFileRelayMode(userId: string | null): FileRelayMode {
  if (!userId) return FILE_RELAY_MODE.DIRECT;
  try { return localStorage.getItem(`${R2_RELAY_PREFERENCE_KEY}:${userId}`) === FILE_RELAY_MODE.R2
    ? FILE_RELAY_MODE.R2 : FILE_RELAY_MODE.DIRECT; } catch { return FILE_RELAY_MODE.DIRECT; }
}
export function saveFileRelayMode(userId: string | null, mode: FileRelayMode): void {
  if (!userId) return;
  try { localStorage.setItem(`${R2_RELAY_PREFERENCE_KEY}:${userId}`, mode); } catch { /* ignore */ }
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

function serverDefaultUploadTransportKey(userId: string, serverId: string): string {
  return `${R2_SERVER_UPLOAD_DEFAULT_KEY_PREFIX}${encodeURIComponent(userId)}:${encodeURIComponent(serverId)}`;
}

export function readServerDefaultUploadTransport(
  userId: string | null,
  serverId: string | null,
): FileRelayMode | null {
  if (!userId || !serverId) return null;
  try {
    const raw = localStorage.getItem(serverDefaultUploadTransportKey(userId, serverId));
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
): void {
  if (!userId || !serverId) return;
  try {
    const key = serverDefaultUploadTransportKey(userId, serverId);
    if (mode === null) {
      localStorage.removeItem(key);
    } else if (mode === FILE_RELAY_MODE.DIRECT || mode === FILE_RELAY_MODE.R2) {
      localStorage.setItem(key, mode);
    }
  } catch { /* ignore */ }
  notifyR2RelayState();
}

export function getCurrentServerDefaultUploadTransport(serverId: string | null): FileRelayMode | null {
  return readServerDefaultUploadTransport(currentUserId, serverId);
}
