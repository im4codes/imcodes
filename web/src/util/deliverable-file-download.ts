import { resolveLocalParentDir } from '@shared/chat-local-path.js';
import { isPreviewHandleRefreshableFailure } from '@shared/direct-file-transfer.js';
import {
  downloadPreviewWithDirectFallback,
  isDirectFileTransferStaleHandleError,
  isFileUploadCanceled,
  selectPreviewDownloadDestination,
  type DirectPreviewDownloadDestination,
} from '../direct-file-transfer.js';
import {
  beginDownloadTransfer,
  failDownloadTransfer,
  isDownloadTransferPaused,
  setDownloadTransferRetry,
} from '../download-transfer-store.js';
import { createDownloadTransferWiring } from '../download-transfer-wiring.js';
import type { WsClient } from '../ws-client.js';

export interface LocalPathMetadataResult {
  exists: boolean;
  isDir: boolean;
  sizeBytes?: number;
  resolvedPath: string;
}

function normalizeComparisonPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '/' || trimmed === '\\') return trimmed;
  if (/^[a-zA-Z]:[\\/]?$/u.test(trimmed)) return trimmed.replace(/\//g, '\\').replace(/^([a-zA-Z]:)$/u, '$1\\');
  return trimmed.replace(/[\\/]+$/u, '');
}

function pathBasenameForLookup(rawPath: string): string {
  const normalized = normalizeComparisonPath(rawPath);
  const parts = normalized.split(/[/\\]/u).filter(Boolean);
  return parts[parts.length - 1] ?? normalized;
}

/**
 * Inspect whether a resolved local path exists and whether it is a file or
 * directory using the daemon's existing `fsListDir` RPC on its parent directory
 * (never guessing from file extensions).
 */
export async function inspectLocalPathMetadata(
  ws: WsClient,
  resolvedPath: string,
  sessionName?: string,
  timeoutMs = 10_000,
): Promise<LocalPathMetadataResult> {
  const trimmed = resolvedPath.trim();
  if (!trimmed) {
    return { exists: false, isDir: false, resolvedPath: trimmed };
  }
  const isRootPath = trimmed === '/'
    || trimmed === '\\'
    || /^[a-zA-Z]:[\\/]?$/u.test(trimmed)
    || /^\\\\[^\\]+\\[^\\]+[\\/]?$/u.test(trimmed);

  // Verify root paths (including drive letters and UNC shares) against the
  // daemon instead of assuming they exist from syntax alone.
  if (isRootPath) {
    return new Promise<LocalPathMetadataResult>((resolve, reject) => {
      let unsub: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        unsub?.();
      };
      try {
        const requestId = ws.fsListDir(trimmed, false, false, {
          ...(sessionName ? { sessionName } : {}),
        });
        timer = setTimeout(() => {
          cleanup();
          reject(new Error('fs_list_timeout'));
        }, timeoutMs);
        unsub = ws.onMessage((msg) => {
          if (msg.type !== 'fs.ls_response' || msg.requestId !== requestId) return;
          cleanup();
          if (msg.status === 'error') {
            resolve({ exists: false, isDir: false, resolvedPath: trimmed });
            return;
          }
          resolve({
            exists: true,
            isDir: true,
            resolvedPath: typeof msg.resolvedPath === 'string' && msg.resolvedPath ? msg.resolvedPath : trimmed,
          });
        });
      } catch (err) {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  const parentDir = resolveLocalParentDir(trimmed, '');
  const targetName = pathBasenameForLookup(trimmed);
  if (!parentDir || !targetName) {
    return { exists: false, isDir: false, resolvedPath: trimmed };
  }

  return new Promise<LocalPathMetadataResult>((resolve, reject) => {
    let unsub: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      unsub?.();
    };
    try {
      const requestId = ws.fsListDir(parentDir, true, true, {
        includeSymlinkNames: true,
        ...(sessionName ? { sessionName } : {}),
      });
      timer = setTimeout(() => {
        cleanup();
        reject(new Error('fs_list_timeout'));
      }, timeoutMs);
      unsub = ws.onMessage((msg) => {
        if (msg.type !== 'fs.ls_response' || msg.requestId !== requestId) return;
        cleanup();
        if (msg.status === 'error') {
          reject(new Error(String(msg.error ?? 'fs_list_failed')));
          return;
        }
        const entries = Array.isArray(msg.entries) ? msg.entries : [];
        const match = entries.find((entry) => entry.name === targetName);
        if (!match) {
          resolve({ exists: false, isDir: false, resolvedPath: trimmed });
          return;
        }
        const resolvedParent = typeof msg.resolvedPath === 'string' && msg.resolvedPath
          ? msg.resolvedPath
          : parentDir;
        const sep = resolvedParent.includes('\\') ? '\\' : '/';
        const fullPath = match.path
          ? match.path
          : (resolvedParent.endsWith('/') || resolvedParent.endsWith('\\')
            ? `${resolvedParent}${match.name}`
            : `${resolvedParent}${sep}${match.name}`);
        resolve({
          exists: true,
          isDir: Boolean(match.isDir),
          ...(typeof match.size === 'number' && Number.isFinite(match.size) ? { sizeBytes: match.size } : {}),
          resolvedPath: fullPath,
        });
      });
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export interface DownloadRemoteDeliverableFileOptions {
  ws: WsClient;
  serverId: string;
  sessionName?: string;
  path: string;
  offlineMessage: string;
  failedMessage: string;
  timeoutMessage: string;
}

/**
 * Download a file on an arbitrary online server/session reusing the exact same
 * `fs.read_response` handle -> `downloadPreviewWithDirectFallback` pipeline
 * used by `ChatView`.
 */
export async function downloadRemoteDeliverableFile({
  ws,
  serverId,
  sessionName,
  path,
  offlineMessage,
  failedMessage,
  timeoutMessage,
}: DownloadRemoteDeliverableFileOptions): Promise<void> {
  if (!ws || !serverId) throw new Error(offlineMessage);
  const fileName = path.replace(/:\d+(?::\d+)?$/, '').split(/[/\\]/).pop() || undefined;
  let destination: DirectPreviewDownloadDestination | null = null;
  try {
    destination = await selectPreviewDownloadDestination(fileName);
  } catch (error) {
    if (isFileUploadCanceled(error)) return;
    // Async server switches lose browser user-gesture activation; fall back to
    // standard browser download instead of failing.
    destination = null;
  }

  const requestHandle = (): Promise<string> => new Promise((resolve, reject) => {
    let unsub: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      unsub?.();
    };
    try {
      const reqId = ws.fsReadFile(path, sessionName, { chatFileReference: true });
      timer = setTimeout(() => {
        cleanup();
        reject(new Error(timeoutMessage));
      }, 30_000);
      unsub = ws.onMessage((msg) => {
        if (msg.type !== 'fs.read_response' || msg.requestId !== reqId) return;
        cleanup();
        if (typeof msg.downloadId === 'string' && msg.downloadId.trim()) {
          resolve(msg.downloadId);
          return;
        }
        reject(new Error(msg.status === 'error' ? String(msg.error ?? failedMessage) : failedMessage));
      });
    } catch (err) {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });

  const { downloadAttachment } = await import('../api.js');
  const transfer = beginDownloadTransfer(fileName ?? path);
  const attempt = async (downloadId: string, signal: AbortSignal) => {
    const wiring = createDownloadTransferWiring(transfer.id);
    await downloadPreviewWithDirectFallback({
      ws,
      serverId,
      previewHandle: downloadId,
      suggestedName: fileName,
      sessionName,
      destination,
      httpFallback: () => {
        const externalRelayOrigin = ws.getExternalRelayOrigin?.() ?? null;
        const opts = { skipR2Fallback: true, ...(externalRelayOrigin ? { externalRelayOrigin } : {}) };
        return sessionName
          ? downloadAttachment(serverId, downloadId, sessionName, signal, opts)
          : downloadAttachment(serverId, downloadId, undefined, signal, opts);
      },
      signal,
      onSaveReady: wiring.onSaveReady,
      onProgress: wiring.onProgress,
      onMode: wiring.onMode,
    });
    wiring.complete(destination);
  };

  setDownloadTransferRetry(transfer.id, async (signal) => {
    const nextHandle = await requestHandle();
    await attempt(nextHandle, signal);
  });

  try {
    try {
      const handle = await requestHandle();
      await attempt(handle, transfer.signal);
    } catch (err) {
      if (!isPreviewHandleRefreshableFailure(err, isDirectFileTransferStaleHandleError) || transfer.signal.aborted) {
        throw err;
      }
      const nextHandle = await requestHandle();
      await attempt(nextHandle, transfer.signal);
    }
  } catch (err) {
    if (isDownloadTransferPaused(transfer.id)) return;
    const canceled = isFileUploadCanceled(err) || transfer.signal.aborted;
    failDownloadTransfer(transfer.id, canceled);
    if (canceled) return;
    throw err instanceof Error ? err : new Error(failedMessage);
  }
}
