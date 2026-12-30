import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { COLLAB_ATTACHMENT_RELAY_LIMITS } from '../../shared/cross-server-collab.js';
import { FS_READ_ERROR_CODES } from '../../shared/fs-read-error-codes.js';
import logger from '../util/logger.js';

export interface CollabAsyncRelayTransferResult {
  remotePath?: string;
  attachmentId: string;
  size: number;
  transport: string;
}

export interface CollabAsyncRelayJob {
  sourcePath: string;
  canonicalPath: string;
  targetServerId: string;
  size: number;
  displayName?: string;
  /** Optional barrier resolved after the foreground sync batch completes so async jobs never starve sync small files. */
  startAfter?: Promise<void>;
  /** Execute the actual Tier 1 P2P / Tier 2 R2 transfer (including alias creation inside the controlled slot). */
  runTransfer: () => Promise<CollabAsyncRelayTransferResult>;
  /** Deliver the completion or sanitized failure follow-up message to the original target/thread. */
  deliverFollowUp: (message: string) => Promise<void>;
  maxInflightJobs?: number;
}

export type CollabAsyncEnqueueResult =
  | { accepted: true; jobId: string }
  | { accepted: false; reason: 'async_queue_full' };

const UNREPRESENTABLE_TAG_CHARS_RE = /[()\r\n]/;
const activeAsyncJobIds = new Set<string>();

function createAsyncConcurrencyLimiter(maxConcurrency: number): {
  run: <T>(fn: () => Promise<T>) => Promise<T>;
  reset: () => void;
} {
  const limit = Math.max(1, Math.trunc(maxConcurrency));
  let active = 0;
  const queue: Array<() => void> = [];
  const release = () => {
    active = Math.max(0, active - 1);
    const next = queue.shift();
    if (next) next();
  };
  return {
    run: async <T>(fn: () => Promise<T>): Promise<T> => {
      if (active >= limit) {
        await new Promise<void>((resolve) => { queue.push(resolve); });
      }
      active += 1;
      try {
        return await fn();
      } finally {
        release();
      }
    },
    reset: () => {
      active = 0;
      queue.length = 0;
    },
  };
}

// One shared global concurrency limiter for ALL background async transfers so
// concurrent messages/broadcasts never exceed COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_CONCURRENCY.
const globalAsyncTransferLimiter = createAsyncConcurrencyLimiter(
  COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_CONCURRENCY,
);

export function formatFileSizeLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${Math.round(bytes)} B`;
}

function sanitizeDisplayName(name: string): string {
  const cleaned = name.replace(/[\r\n\t\u0000-\u001f\u007f[\]()]+/g, ' ').trim();
  return cleaned.slice(0, 120) || 'attachment';
}

export function sanitizeAsyncRelayFailure(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  return cleaned.slice(0, 200) || 'transfer_failed';
}

export function formatDeferredAttachmentPlaceholder(displayName: string, sizeBytes: number): string {
  const safeName = sanitizeDisplayName(displayName);
  return `[background transfer in progress: ${safeName} (${formatFileSizeLabel(sizeBytes)}); new remote path will follow]`;
}

export function formatRejectedAttachmentPlaceholder(
  displayName: string,
  sizeBytes: number,
  reason: typeof FS_READ_ERROR_CODES.FILE_TOO_LARGE | 'async_queue_full',
): string {
  const safeName = sanitizeDisplayName(displayName);
  const sizeLabel = formatFileSizeLabel(sizeBytes);
  if (reason === FS_READ_ERROR_CODES.FILE_TOO_LARGE) {
    return `[attachment rejected: ${safeName} (${sizeLabel}) exceeds maximum transfer size limit]`;
  }
  return `[attachment not sent: ${safeName} (${sizeLabel}) — background transfer queue full]`;
}

function formatMarkdownLinkDestination(remotePath: string): string {
  return /[\s()<>]/.test(remotePath) ? `<${remotePath}>` : remotePath;
}

export function formatAsyncDeliveryFollowUp(params: {
  displayName: string;
  remotePath: string;
  size: number;
  transport: string;
}): string {
  const safeName = sanitizeDisplayName(params.displayName);
  const sizeLabel = formatFileSizeLabel(params.size);
  const link = `[${safeName}](${formatMarkdownLinkDestination(params.remotePath)})`;
  const tag = UNREPRESENTABLE_TAG_CHARS_RE.test(params.remotePath) ? '' : ` #1:(${params.remotePath})`;
  return `[Attachment delivered] ${link}${tag} (${sizeLabel}, via ${params.transport})`;
}

export function formatAsyncFailureFollowUp(params: {
  displayName: string;
  size: number;
  reason: string;
}): string {
  const safeName = sanitizeDisplayName(params.displayName);
  const sizeLabel = formatFileSizeLabel(params.size);
  return `[Attachment transfer failed] ${safeName} (${sizeLabel}): ${params.reason}`;
}

export function getActiveCollabAsyncRelayJobsCount(): number {
  return activeAsyncJobIds.size;
}

export function enqueueCollabAsyncAttachmentRelay(job: CollabAsyncRelayJob): CollabAsyncEnqueueResult {
  const cap = Math.max(1, Math.trunc(job.maxInflightJobs ?? COLLAB_ATTACHMENT_RELAY_LIMITS.ASYNC_MAX_INFLIGHT_JOBS));
  if (activeAsyncJobIds.size >= cap) {
    return { accepted: false, reason: 'async_queue_full' };
  }
  const jobId = `async_relay_${randomUUID()}`;
  const displayName = job.displayName?.trim() || basename(job.canonicalPath) || basename(job.sourcePath);
  activeAsyncJobIds.add(jobId);

  const run = async (): Promise<void> => {
    let followUp: string;
    try {
      if (job.startAfter) {
        await job.startAfter;
      }
      const res = await globalAsyncTransferLimiter.run(() => job.runTransfer());
      const remotePath = res?.remotePath?.trim();
      if (!remotePath) {
        followUp = formatAsyncFailureFollowUp({
          displayName,
          size: job.size,
          reason: 'missing_remote_path',
        });
      } else {
        followUp = formatAsyncDeliveryFollowUp({
          displayName,
          remotePath,
          size: res.size ?? job.size,
          transport: res.transport || 'direct',
        });
      }
    } catch (err) {
      followUp = formatAsyncFailureFollowUp({
        displayName,
        size: job.size,
        reason: sanitizeAsyncRelayFailure(err),
      });
    }
    try {
      await job.deliverFollowUp(followUp);
    } catch (err) {
      logger.warn(
        { err, jobId, targetServerId: job.targetServerId },
        'Failed to deliver async collab attachment follow-up message',
      );
    } finally {
      activeAsyncJobIds.delete(jobId);
    }
  };

  void run();
  return { accepted: true, jobId };
}

export function __resetCollabAsyncRelayStateForTests(): void {
  activeAsyncJobIds.clear();
  globalAsyncTransferLimiter.reset();
}
