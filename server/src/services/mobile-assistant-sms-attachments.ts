import crypto from 'node:crypto';
import {
  ATTACHMENT_MIME,
  normalizeAttachmentMime,
  sniffAttachmentMime,
} from '../../../shared/attachment-delivery.js';
import { MOBILE_ASSISTANT_ERROR } from '../../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_SMS_API_PATH,
  MOBILE_ASSISTANT_SMS_LIMITS,
  clampSmsAttachmentFilename,
  type MobileAssistantSmsAttachment,
  type MobileAssistantSmsMessage,
} from '../../../shared/mobile-assistant-sms.js';
import type { Database } from '../db/client.js';
import type { EnvConfig } from '../env.js';
import {
  BlobStorageError,
  createBlobStorageFromEnv,
  type BlobRef,
  type BlobStorageService,
} from '../storage/blob-storage.js';
import logger from '../util/logger.js';
import type { SmsRuleServiceResult } from './mobile-assistant-sms-rules.js';

export interface MobileAssistantSmsAttachmentRow {
  id: string;
  user_id: string;
  message_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number | string;
  sha256: string;
  storage_backend: string;
  storage_key: string;
  created_at: number | string;
}

export interface RawSmsAttachmentFile {
  filename: string;
  declaredMimeType?: string | null;
  bytes: Buffer;
}

export interface PendingSmsAttachment {
  /** Optional pre-generated attachment ID so callers can pre-check byte envelopes before writing blobs. */
  id?: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  bytes: Buffer;
}

export const SMS_ATTACHMENT_SELECT_COLUMNS = `
  id, user_id, message_id, filename, mime_type, size_bytes,
  sha256, storage_backend, storage_key, created_at
`;

const ACTIVE_SNIFFED_MIMES: ReadonlySet<string> = new Set([
  ATTACHMENT_MIME.HTML,
  ATTACHMENT_MIME.SVG,
  ATTACHMENT_MIME.XML,
]);

const STRONG_BINARY_SNIFFED_MIMES: ReadonlySet<string> = new Set([
  ATTACHMENT_MIME.PNG,
  ATTACHMENT_MIME.JPEG,
  ATTACHMENT_MIME.GIF,
  ATTACHMENT_MIME.WEBP,
  ATTACHMENT_MIME.AVIF,
  ATTACHMENT_MIME.BMP,
  ATTACHMENT_MIME.PDF,
]);

const BLOCKED_DECLARED_MIMES: ReadonlySet<string> = new Set([
  ATTACHMENT_MIME.HTML,
  'application/xhtml+xml',
  ATTACHMENT_MIME.SVG,
  ATTACHMENT_MIME.XML,
  'text/xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
]);

const OOXML_MIME_PREFIX = 'application/vnd.openxmlformats-officedocument.';

let registeredBlobStorage: BlobStorageService | null = null;

/**
 * Inject the server's shared `BlobStorageService` instance. Passing `null`
 * clears the override (used by tests to restore lazy env-based resolution).
 */
export function registerMobileAssistantSmsBlobStorage(blobStorage: BlobStorageService | null): void {
  registeredBlobStorage = blobStorage;
}

export function resolveMobileAssistantSmsBlobStorage(env?: Partial<EnvConfig>): BlobStorageService {
  if (registeredBlobStorage) return registeredBlobStorage;
  return createBlobStorageFromEnv(env ?? process.env);
}

/**
 * Build a strictly valid 2-segment blob key compatible with both local
 * (`STORAGE_KEY_RE`) and S3-compatible backends.
 */
export function buildSmsAttachmentBlobKey(userId: string, attachmentId: string): string {
  const userHash16 = crypto.createHash('sha256').update(userId).digest('hex').slice(0, 16);
  return `smsatt_${userHash16}/${attachmentId}`;
}

export function generateSmsAttachmentId(): string {
  return `smsatt_${crypto.randomBytes(12).toString('hex')}`;
}

function isSafeDeclaredNonActiveMime(declaredBare: string): boolean {
  if (!declaredBare || BLOCKED_DECLARED_MIMES.has(declaredBare)) return false;
  if (declaredBare.startsWith('audio/') || declaredBare.startsWith('video/')) return true;
  if (declaredBare.startsWith(OOXML_MIME_PREFIX)) return true;
  return (
    declaredBare === 'application/msword'
    || declaredBare === 'application/vnd.ms-excel'
    || declaredBare === 'application/vnd.ms-powerpoint'
    || declaredBare === 'application/json'
    || declaredBare === 'text/csv'
    || declaredBare === 'text/markdown'
    || declaredBare === 'text/calendar'
    || declaredBare === 'text/vcard'
    || declaredBare === 'text/x-vcard'
    || declaredBare === 'text/tab-separated-values'
  );
}

/**
 * Derive stored MIME type from a bounded content sniff first. Active document
 * formats (HTML/SVG/XML) always retain their sniffed label so spoofed uploads
 * can never bypass forced `Content-Disposition: attachment` delivery.
 */
export function resolveSmsAttachmentMimeType(bytes: Buffer, declaredMime?: string | null): string {
  const sniffed = sniffAttachmentMime(bytes);
  const declaredBare = normalizeAttachmentMime(declaredMime);
  let chosen: string = sniffed;

  if (ACTIVE_SNIFFED_MIMES.has(sniffed)) {
    chosen = sniffed;
  } else if (STRONG_BINARY_SNIFFED_MIMES.has(sniffed)) {
    chosen = sniffed;
  } else if (sniffed === ATTACHMENT_MIME.ZIP) {
    if (declaredBare.startsWith(OOXML_MIME_PREFIX)) {
      chosen = declaredBare;
    }
  } else if (sniffed === ATTACHMENT_MIME.TEXT || sniffed === ATTACHMENT_MIME.BINARY) {
    if (isSafeDeclaredNonActiveMime(declaredBare)) {
      chosen = declaredBare;
    }
  }

  return chosen.slice(0, MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENT_MIME_CHARS);
}

export function preparePendingSmsAttachments(
  files: readonly RawSmsAttachmentFile[],
): SmsRuleServiceResult<PendingSmsAttachment[]> {
  if (files.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENTS_PER_MESSAGE) {
    return {
      ok: false,
      status: 400,
      errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
      error: `maximum ${MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`,
    };
  }

  let totalBytes = 0;
  const prepared: PendingSmsAttachment[] = [];
  for (const file of files) {
    if (file.bytes.byteLength <= 0) {
      return {
        ok: false,
        status: 400,
        errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
        error: 'empty attachment file is not allowed',
      };
    }
    if (file.bytes.byteLength > MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENT_BYTES) {
      return {
        ok: false,
        status: 413,
        errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
        error: `attachment exceeds max ${MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENT_BYTES} bytes`,
      };
    }
    totalBytes += file.bytes.byteLength;
    if (totalBytes > MOBILE_ASSISTANT_SMS_LIMITS.MAX_MULTIPART_INGEST_BYTES) {
      return {
        ok: false,
        status: 413,
        errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
        error: `total attachments exceed max ${MOBILE_ASSISTANT_SMS_LIMITS.MAX_MULTIPART_INGEST_BYTES} bytes`,
      };
    }

    const filename = clampSmsAttachmentFilename(file.filename);
    const mimeType = resolveSmsAttachmentMimeType(file.bytes, file.declaredMimeType);
    const sha256 = crypto.createHash('sha256').update(file.bytes).digest('hex');
    prepared.push({
      filename,
      mimeType,
      sizeBytes: file.bytes.byteLength,
      sha256,
      bytes: file.bytes,
    });
  }
  return { ok: true, value: prepared };
}

function toFiniteNumber(value: number | string | null | undefined, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

export function toSmsAttachmentSummary(row: MobileAssistantSmsAttachmentRow): MobileAssistantSmsAttachment {
  return {
    id: row.id,
    messageId: row.message_id,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: Math.round(toFiniteNumber(row.size_bytes, 0)),
    sha256: row.sha256,
    downloadPath: MOBILE_ASSISTANT_SMS_API_PATH.attachmentById(row.id),
    createdAt: Math.round(toFiniteNumber(row.created_at, 0)),
  };
}

export async function deleteAttachmentBlobsBestEffort(
  blobStorage: BlobStorageService,
  refs: readonly BlobRef[],
): Promise<void> {
  for (const ref of refs) {
    try {
      await blobStorage.delete(ref);
    } catch (err) {
      logger.warn({ backend: ref.backend, key: ref.key, err }, 'SMS attachment blob cleanup failed');
    }
  }
}

export async function persistMessageAttachments(input: {
  db: Database;
  blobStorage: BlobStorageService;
  userId: string;
  messageId: string;
  attachments: readonly PendingSmsAttachment[];
  now: number;
  writtenRefs?: BlobRef[];
  cleanupOnError?: boolean;
}): Promise<MobileAssistantSmsAttachment[]> {
  if (input.attachments.length === 0) return [];

  const writtenRefs = input.writtenRefs ?? [];
  const shouldCleanupOnError = input.cleanupOnError !== false;
  const insertedIds: string[] = [];
  const saved: MobileAssistantSmsAttachment[] = [];

  try {
    for (const att of input.attachments) {
      const id = att.id ?? generateSmsAttachmentId();
      const key = buildSmsAttachmentBlobKey(input.userId, id);
      const written = await input.blobStorage.write({
        key,
        bytes: att.bytes,
        contentType: att.mimeType,
      });
      writtenRefs.push({ backend: written.backend, key: written.key });

      await input.db.execute(
        `INSERT INTO mobile_assistant_sms_attachments (
           id, user_id, message_id, filename, mime_type, size_bytes,
           sha256, storage_backend, storage_key, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          id,
          input.userId,
          input.messageId,
          att.filename,
          att.mimeType,
          written.sizeBytes,
          written.sha256 || att.sha256,
          written.backend,
          written.key,
          input.now,
        ],
      );
      insertedIds.push(id);
      saved.push({
        id,
        messageId: input.messageId,
        filename: att.filename,
        mimeType: att.mimeType,
        sizeBytes: written.sizeBytes,
        sha256: written.sha256 || att.sha256,
        downloadPath: MOBILE_ASSISTANT_SMS_API_PATH.attachmentById(id),
        createdAt: input.now,
      });
    }
    return saved;
  } catch (err) {
    if (shouldCleanupOnError) {
      for (const id of insertedIds) {
        await input.db.execute(
          'DELETE FROM mobile_assistant_sms_attachments WHERE id = $1 AND user_id = $2',
          [id, input.userId],
        ).catch(() => undefined);
      }
      await deleteAttachmentBlobsBestEffort(input.blobStorage, writtenRefs);
    }
    throw err;
  }
}

export async function hydrateMessagesAttachments(
  db: Database,
  userId: string,
  messages: readonly MobileAssistantSmsMessage[],
): Promise<MobileAssistantSmsMessage[]> {
  if (messages.length === 0) return [];
  const messageIds = messages.map((m) => m.id);
  const rows = await db.query<MobileAssistantSmsAttachmentRow>(
    `SELECT ${SMS_ATTACHMENT_SELECT_COLUMNS}
       FROM mobile_assistant_sms_attachments
      WHERE user_id = $1 AND message_id = ANY($2)
      ORDER BY created_at ASC, id ASC`,
    [userId, messageIds],
  );
  if (rows.length === 0) {
    return messages.map((msg) => ({ ...msg }));
  }

  const byMessageId = new Map<string, MobileAssistantSmsAttachment[]>();
  for (const row of rows) {
    const summary = toSmsAttachmentSummary(row);
    const list = byMessageId.get(row.message_id);
    if (list) list.push(summary);
    else byMessageId.set(row.message_id, [summary]);
  }
  return messages.map((msg) => {
    const atts = byMessageId.get(msg.id);
    return atts && atts.length > 0 ? { ...msg, attachments: atts } : { ...msg };
  });
}

export async function listAttachmentBlobRefsByMessageIds(
  db: Database,
  userId: string,
  messageIds: readonly string[],
): Promise<BlobRef[]> {
  if (messageIds.length === 0) return [];
  const rows = await db.query<{ storage_backend: string; storage_key: string }>(
    `SELECT storage_backend, storage_key
       FROM mobile_assistant_sms_attachments
      WHERE user_id = $1 AND message_id = ANY($2)`,
    [userId, messageIds],
  );
  return rows.map((row) => ({
    backend: row.storage_backend,
    key: row.storage_key,
  }));
}

export async function getSmsAttachmentForUser(
  db: Database,
  userId: string,
  attachmentId: string,
): Promise<MobileAssistantSmsAttachmentRow | null> {
  return db.queryOne<MobileAssistantSmsAttachmentRow>(
    `SELECT ${SMS_ATTACHMENT_SELECT_COLUMNS}
       FROM mobile_assistant_sms_attachments
      WHERE id = $1 AND user_id = $2`,
    [attachmentId, userId],
  );
}

export async function readSmsAttachmentBytes(
  blobStorage: BlobStorageService,
  row: Pick<MobileAssistantSmsAttachmentRow, 'storage_backend' | 'storage_key'>,
): Promise<Buffer | null> {
  try {
    return await blobStorage.read({
      backend: row.storage_backend,
      key: row.storage_key,
    });
  } catch (err) {
    if (err instanceof BlobStorageError && err.code === 'blob_not_found') {
      return null;
    }
    throw err;
  }
}
