import {
  FILE_TRANSFER_HTTP_RELAY_ERROR,
  FILE_TRANSFER_UPLOAD_ERROR_CODE,
} from '@shared/transport/file-transfer.js';

/**
 * True when a file-transfer error indicates the daemon ran out of disk space
 * (ENOSPC). The daemon tags such errors with a shared code, the server responds
 * HTTP 507, and the daemon's raw ENOSPC text rides along in the message — so an
 * ApiError surfaces as e.g. "API 507: insufficient_capacity". Match any of them.
 * Shared by the upload composer and the attachment download/preview button.
 */
export function isInsufficientCapacityError(body: string): boolean {
  return body.includes(FILE_TRANSFER_UPLOAD_ERROR_CODE.INSUFFICIENT_CAPACITY)
    || body.includes('507')
    || body.includes('ENOSPC')
    || body.includes('no space left');
}

export function httpFileRelayDisabledBody(): string {
  return JSON.stringify({ error: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED });
}

export function isHttpFileRelayDisabledError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const rec = error as { code?: unknown; message?: unknown };
    if (rec.code === FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED) return true;
    if (typeof rec.message === 'string' && rec.message.includes(FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED)) return true;
  }
  return typeof error === 'string' && error.includes(FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED);
}
