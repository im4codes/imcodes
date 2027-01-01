import { Hono, type Context } from 'hono';
import {
  attachmentContentDisposition,
  resolveAttachmentDelivery,
} from '../../../shared/attachment-delivery.js';
import {
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_LIMITS,
  clampMobileAssistantTimeoutMs,
} from '../../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_SMS_API_PATH,
  MOBILE_ASSISTANT_SMS_LIMITS,
  MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS,
  MOBILE_ASSISTANT_SMS_READ_SOURCE,
  MOBILE_ASSISTANT_SMS_SOURCE,
  MOBILE_ASSISTANT_SMS_SUBPATH,
  normalizeSmsAttachmentId,
  normalizeSmsId,
  normalizeSmsOptionalDeviceId,
  normalizeSmsWebhookToken,
  type MobileAssistantSmsLiveSyncStatus,
} from '../../../shared/mobile-assistant-sms.js';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { invokeMobileAssistantDeviceCommand } from '../services/mobile-assistant-invoke.js';
import {
  getSmsAttachmentForUser,
  preparePendingSmsAttachments,
  readSmsAttachmentBytes,
  resolveMobileAssistantSmsBlobStorage,
  type PendingSmsAttachment,
  type RawSmsAttachmentFile,
} from '../services/mobile-assistant-sms-attachments.js';
import {
  clearSmsMessages,
  createSmsRule,
  createSmsWebhook,
  deleteSmsMessage,
  deleteSmsRule,
  deleteSmsWebhook,
  getSmsFilterSettings,
  ingestAndroidSmsBatch,
  ingestSmsItems,
  ingestSmsViaWebhookToken,
  listSmsMessages,
  listSmsRules,
  listSmsWebhooks,
  normalizeLivePulledSmsMessages,
  parseSmsReadQueryParams,
  resolveEnabledSmsWebhookByToken,
  rotateSmsWebhookToken,
  saveSmsFilterSettings,
  updateSmsRule,
  updateSmsWebhook,
} from '../services/mobile-assistant-sms.js';
import { PayloadTooLargeError, readStreamBytesBounded } from '../util/bounded-stream.js';
import { dispatchMobileAssistantWakePush } from './push.js';

export const mobileAssistantSmsRoutes = new Hono<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>();

type RouteContext = Context<{
  Bindings: Env;
  Variables: { userId: string; role: string; authServerId?: string };
}>;

async function resolveOwnerAuthority(c: RouteContext, allowOwnerDaemon: boolean) {
  const authority = await resolveDaemonCallerAuthority(
    c as unknown as Parameters<typeof resolveDaemonCallerAuthority>[0],
    { denyParticipant: true },
  );
  if (!authority.ok) return { ok: false as const, response: daemonScopeFailure(c, authority) };
  if (!allowOwnerDaemon && authority.isDaemon) {
    return {
      ok: false as const,
      response: c.json(
        { ok: false, errorCode: MOBILE_ASSISTANT_ERROR.FORBIDDEN, error: 'human authentication required' },
        403,
      ),
    };
  }
  return { ok: true as const, actorUserId: authority.actorUserId };
}

function buildWebhookUrl(c: RouteContext, token: string): string {
  const url = new URL(c.req.url);
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || url.protocol.replace(/:$/, '');
  const host = c.req.header('x-forwarded-host')?.split(',')[0]?.trim() || url.host;
  return `${proto}://${host}${MOBILE_ASSISTANT_SMS_API_PATH.webhookIngest(token)}`;
}

const MULTIPART_FILE_FIELD_NAMES = new Set(['attachments', 'attachment', 'files', 'file']);

export function isMultipartContentType(header: string | undefined): boolean {
  return (header ?? '').trim().toLowerCase().startsWith('multipart/form-data');
}

function isFormDataFile(entry: unknown): entry is File {
  return Boolean(
    entry
    && typeof entry !== 'string'
    && typeof (entry as { arrayBuffer?: unknown }).arrayBuffer === 'function',
  );
}

function parseFormBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const norm = value.trim().toLowerCase();
  if (norm === 'true' || norm === '1') return true;
  if (norm === 'false' || norm === '0') return false;
  return undefined;
}

export function readFormTextField(formData: FormData, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = formData.get(key);
    if (typeof val === 'string') return val;
  }
  return undefined;
}

export async function parseBoundedSmsMultipart(
  c: RouteContext,
): Promise<
  | { ok: true; formData: FormData; attachments: PendingSmsAttachment[] }
  | { ok: false; response: Response }
> {
  const maxBytes = MOBILE_ASSISTANT_SMS_LIMITS.MAX_MULTIPART_INGEST_BYTES;
  const rawLenHeader = c.req.header('content-length');
  if (rawLenHeader) {
    const declared = Number(rawLenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return {
        ok: false,
        response: c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'payload too large' }, 413),
      };
    }
  }

  let formData: FormData;
  try {
    const stream = c.req.raw.body;
    if (stream) {
      const rawBytes = await readStreamBytesBounded(stream, maxBytes);
      const boundedHeaders = new Headers(c.req.raw.headers);
      boundedHeaders.delete('content-length');
      formData = await new Request(c.req.raw.url, {
        method: c.req.raw.method,
        headers: boundedHeaders,
        body: new Uint8Array(rawBytes),
      }).formData();
    } else {
      formData = await c.req.formData();
    }
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return {
        ok: false,
        response: c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'payload too large' }, 413),
      };
    }
    return {
      ok: false,
      response: c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid multipart body' }, 400),
    };
  }

  const rawFiles: File[] = [];
  for (const fieldName of MULTIPART_FILE_FIELD_NAMES) {
    for (const entry of formData.getAll(fieldName)) {
      if (isFormDataFile(entry)) rawFiles.push(entry);
    }
  }
  if (rawFiles.length > MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENTS_PER_MESSAGE) {
    return {
      ok: false,
      response: c.json(
        {
          ok: false,
          errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
          error: `maximum ${MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`,
        },
        400,
      ),
    };
  }

  const extracted: RawSmsAttachmentFile[] = [];
  let totalFileBytes = 0;
  for (const file of rawFiles) {
    if (file.size > MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENT_BYTES) {
      return {
        ok: false,
        response: c.json(
          {
            ok: false,
            errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
            error: `attachment exceeds max ${MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENT_BYTES} bytes`,
          },
          413,
        ),
      };
    }
    totalFileBytes += file.size;
    if (totalFileBytes > maxBytes) {
      return {
        ok: false,
        response: c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'payload too large' }, 413),
      };
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    extracted.push({
      filename: file.name || 'file',
      declaredMimeType: file.type || null,
      bytes,
    });
  }

  const prepared = preparePendingSmsAttachments(extracted);
  if (!prepared.ok) {
    return {
      ok: false,
      response: c.json({ ok: false, errorCode: prepared.errorCode, error: prepared.error }, prepared.status),
    };
  }

  return { ok: true, formData, attachments: prepared.value };
}

function buildFlatSmsPayloadFromForm(formData: FormData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const assign = (target: string, ...keys: string[]) => {
    const val = readFormTextField(formData, ...keys);
    if (val !== undefined) out[target] = val;
  };
  assign('sender', 'sender', 'from');
  assign('body', 'body', 'text', 'content', 'message');
  assign('receivedAt', 'receivedAt', 'received_at', 'receivedAtMs', 'received_at_ms', 'timestamp');
  assign('deviceId', 'deviceId', 'device_id');
  assign('deviceName', 'deviceName', 'device_name');
  assign('sourceMsgId', 'sourceMsgId', 'source_msg_id', 'messageId', 'message_id');
  assign('source', 'source');
  assign('category', 'category');
  assign('title', 'title');
  assign('appName', 'appName', 'app_name');
  assign('packageName', 'packageName', 'package_name');
  assign('metadata', 'metadata');
  return out;
}

// ---------------------------------------------------------------------------
// Unauthenticated token-bound webhook ingest (Apple Shortcuts / generic HTTP)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.post(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOK_INGEST, async (c) => {
  const token = normalizeSmsWebhookToken(c.req.param('token'));
  if (!token) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'webhook not found' }, 404);
  }

  // Validate webhook existence, enabled state, and rate limit before buffering large multipart uploads.
  const preResolved = await resolveEnabledSmsWebhookByToken(c.env.DB, token);
  if (!preResolved.ok) {
    return c.json({ ok: false, errorCode: preResolved.errorCode, error: preResolved.error }, preResolved.status);
  }

  let parsedPayload: unknown;
  let attachments: PendingSmsAttachment[] = [];
  if (isMultipartContentType(c.req.header('content-type'))) {
    const multipart = await parseBoundedSmsMultipart(c);
    if (!multipart.ok) return multipart.response;
    attachments = multipart.attachments;
    const rawPayloadField = readFormTextField(multipart.formData, 'payload');
    if (rawPayloadField !== undefined && rawPayloadField.trim() !== '') {
      try {
        parsedPayload = JSON.parse(rawPayloadField);
      } catch {
        return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON payload field' }, 400);
      }
    } else {
      parsedPayload = buildFlatSmsPayloadFromForm(multipart.formData);
    }
  } else {
    const contentLengthHeader = c.req.header('content-length');
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > MOBILE_ASSISTANT_SMS_LIMITS.MAX_WEBHOOK_BODY_BYTES) {
        return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'payload too large' }, 413);
      }
    }

    const rawText = await c.req.text().catch(() => null);
    if (rawText === null) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid request body' }, 400);
    }
    if (Buffer.byteLength(rawText, 'utf8') > MOBILE_ASSISTANT_SMS_LIMITS.MAX_WEBHOOK_BODY_BYTES) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'payload too large' }, 413);
    }

    try {
      parsedPayload = JSON.parse(rawText);
    } catch {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
    }
  }

  const blobStorage = resolveMobileAssistantSmsBlobStorage(c.env);
  const result = await ingestSmsViaWebhookToken(c.env.DB, token, parsedPayload, Date.now(), {
    attachments,
    blobStorage,
    preResolvedWebhook: preResolved.value,
  });
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }

  return c.json({
    ok: true,
    webhookId: result.value.webhookId,
    accepted: result.value.accepted,
    attachmentsAccepted: result.value.attachmentsAccepted,
    deduped: result.value.deduped,
    filteredOtp: result.value.filteredOtp,
    filteredByRule: result.value.filteredByRule,
    filteredReasons: result.value.filteredReasons,
    rulesTriggered: result.value.rulesTriggered,
    rulesDispatched: result.value.rulesDispatched,
  });
});

// ---------------------------------------------------------------------------
// Per-user SMS webhooks CRUD (human owner only)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.get(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOKS, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const webhooks = await listSmsWebhooks(c.env.DB, auth.actorUserId);
  return c.json({ ok: true, webhooks });
});

mobileAssistantSmsRoutes.post(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOKS, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await createSmsWebhook(c.env.DB, auth.actorUserId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }

  return c.json({
    ok: true,
    webhook: result.value.webhook,
    token: result.value.token,
    webhookUrl: buildWebhookUrl(c, result.value.token),
  }, 201);
});

mobileAssistantSmsRoutes.patch(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOK_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const webhookId = normalizeSmsId(c.req.param('id'));
  if (!webhookId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid webhook id' }, 400);
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await updateSmsWebhook(c.env.DB, auth.actorUserId, webhookId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, webhook: result.value });
});

mobileAssistantSmsRoutes.post(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOK_ROTATE, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const webhookId = normalizeSmsId(c.req.param('id'));
  if (!webhookId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid webhook id' }, 400);
  }

  const result = await rotateSmsWebhookToken(c.env.DB, auth.actorUserId, webhookId);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }

  return c.json({
    ok: true,
    webhook: result.value.webhook,
    token: result.value.token,
    webhookUrl: buildWebhookUrl(c, result.value.token),
  });
});

mobileAssistantSmsRoutes.delete(MOBILE_ASSISTANT_SMS_SUBPATH.WEBHOOK_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const webhookId = normalizeSmsId(c.req.param('id'));
  if (!webhookId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid webhook id' }, 400);
  }

  const deleted = await deleteSmsWebhook(c.env.DB, auth.actorUserId, webhookId);
  if (!deleted) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'webhook not found' }, 404);
  }
  return c.json({ ok: true, id: webhookId });
});

// ---------------------------------------------------------------------------
// Unified SMS filter settings (default + optional per-device override)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.get(MOBILE_ASSISTANT_SMS_SUBPATH.FILTER, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const deviceField = normalizeSmsOptionalDeviceId(c.req.query('deviceId'));
  if (!deviceField.ok) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' }, 400);
  }

  const settings = await getSmsFilterSettings(c.env.DB, auth.actorUserId, deviceField.value ?? null);
  return c.json({ ok: true, ...settings });
});

mobileAssistantSmsRoutes.put(MOBILE_ASSISTANT_SMS_SUBPATH.FILTER, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await saveSmsFilterSettings(c.env.DB, auth.actorUserId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, ...result.value });
});

// ---------------------------------------------------------------------------
// Authenticated batch / multipart ingest (human owner only)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.post(MOBILE_ASSISTANT_SMS_SUBPATH.INGEST, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  let body: Record<string, unknown>;
  let attachments: PendingSmsAttachment[] = [];
  if (isMultipartContentType(c.req.header('content-type'))) {
    const multipart = await parseBoundedSmsMultipart(c);
    if (!multipart.ok) return multipart.response;
    attachments = multipart.attachments;

    const rawPayloadField = readFormTextField(multipart.formData, 'payload');
    if (rawPayloadField !== undefined && rawPayloadField.trim() !== '') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawPayloadField);
      } catch {
        return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON payload field' }, 400);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON payload field' }, 400);
      }
      const parsedRecord = parsed as Record<string, unknown>;
      if (Array.isArray(parsedRecord.messages)) {
        body = parsedRecord;
      } else {
        // Wrap single-message payload JSON for convenience alongside flat form uploads.
        const source = readFormTextField(multipart.formData, 'source') ?? parsedRecord.source;
        const deviceId = readFormTextField(multipart.formData, 'deviceId', 'device_id') ?? parsedRecord.deviceId;
        const blockOtp = parseFormBoolean(readFormTextField(multipart.formData, 'blockOtp'));
        body = {
          ...(source !== undefined ? { source } : {}),
          ...(deviceId !== undefined ? { deviceId } : {}),
          ...(blockOtp !== undefined ? { blockOtp } : {}),
          messages: [parsedRecord],
        };
      }
    } else {
      const flat = buildFlatSmsPayloadFromForm(multipart.formData);
      const blockOtp = parseFormBoolean(readFormTextField(multipart.formData, 'blockOtp'));
      body = {
        ...(flat.source !== undefined ? { source: flat.source } : {}),
        ...(flat.deviceId !== undefined ? { deviceId: flat.deviceId } : {}),
        ...(blockOtp !== undefined ? { blockOtp } : {}),
        messages: [flat],
      };
    }
  } else {
    const parsed = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
    }
    body = parsed;
  }

  const blobStorage = resolveMobileAssistantSmsBlobStorage(c.env);
  const result = await ingestAndroidSmsBatch(c.env.DB, auth.actorUserId, body, Date.now(), {
    attachments,
    blobStorage,
  });
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }

  return c.json({
    ok: true,
    accepted: result.value.accepted,
    attachmentsAccepted: result.value.attachmentsAccepted,
    deduped: result.value.deduped,
    duplicates: result.value.duplicates,
    filteredOtp: result.value.filteredOtp,
    filteredByRule: result.value.filteredByRule,
    filteredByFilter: result.value.filteredByFilter,
    filteredReasons: result.value.filteredReasons,
    maxSeq: result.value.maxSeq,
    rulesTriggered: result.value.rulesTriggered,
    rulesDispatched: result.value.rulesDispatched,
  });
});

// ---------------------------------------------------------------------------
// Authenticated attachment download (owner human OR owner daemon token)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.get(MOBILE_ASSISTANT_SMS_SUBPATH.ATTACHMENT_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, true);
  if (!auth.ok) return auth.response;

  const attachmentId = normalizeSmsAttachmentId(c.req.param('id'));
  if (!attachmentId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid attachment id' }, 400);
  }

  const row = await getSmsAttachmentForUser(c.env.DB, auth.actorUserId, attachmentId);
  if (!row) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'attachment not found' }, 404);
  }

  const blobStorage = resolveMobileAssistantSmsBlobStorage(c.env);
  const bytes = await readSmsAttachmentBytes(blobStorage, row);
  if (!bytes) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'attachment not found' }, 404);
  }

  const delivery = resolveAttachmentDelivery(row.mime_type);
  const disposition = attachmentContentDisposition(delivery.disposition, row.filename);
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'Content-Type': delivery.contentType,
      'Content-Disposition': disposition,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, no-store',
      ...delivery.securityHeaders,
    },
  });
});

// ---------------------------------------------------------------------------
// Unified inbox read (owner human OR owner daemon) & delete (human owner only)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.get(MOBILE_ASSISTANT_SMS_SUBPATH.MESSAGES, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, true);
  if (!auth.ok) return auth.response;

  const parsedQuery = parseSmsReadQueryParams({
    source: c.req.query('source'),
    deviceId: c.req.query('deviceId'),
    category: c.req.query('category'),
    sender: c.req.query('sender'),
    query: c.req.query('query'),
    sinceMs: c.req.query('sinceMs'),
    untilMs: c.req.query('untilMs'),
    afterSeq: c.req.query('afterSeq'),
    limit: c.req.query('limit'),
    includeOtp: c.req.query('includeOtp'),
  });
  if (!parsedQuery.ok) {
    return c.json({ ok: false, errorCode: parsedQuery.errorCode, error: parsedQuery.error }, parsedQuery.status);
  }

  const syncLiveParam = c.req.query('syncLive');
  const shouldSyncLive =
    syncLiveParam === '1'
    || syncLiveParam === 'true'
    || (syncLiveParam === undefined && parsedQuery.value.source === MOBILE_ASSISTANT_SMS_READ_SOURCE.DEVICE);

  let liveSyncStatus: MobileAssistantSmsLiveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.SKIPPED;
  let liveSyncError: string | undefined;
  let liveSyncedCount = 0;

  if (shouldSyncLive) {
    const rawTimeout = c.req.query('timeoutMs');
    const timeoutMs = clampMobileAssistantTimeoutMs(
      rawTimeout !== undefined && rawTimeout !== '' ? Number(rawTimeout) : MOBILE_ASSISTANT_LIMITS.DEFAULT_TIMEOUT_MS,
    );
    const livePayload: Record<string, unknown> = { limit: parsedQuery.value.limit };
    if (parsedQuery.value.sinceMs !== null) livePayload.sinceMs = parsedQuery.value.sinceMs;
    if (parsedQuery.value.untilMs !== null) livePayload.untilMs = parsedQuery.value.untilMs;
    if (parsedQuery.value.sender) livePayload.sender = parsedQuery.value.sender;
    if (parsedQuery.value.query) livePayload.query = parsedQuery.value.query;
    if (parsedQuery.value.includeOtp) livePayload.includeOtp = true;

    const invokeOutcome = await invokeMobileAssistantDeviceCommand({
      db: c.env.DB,
      env: c.env,
      userId: auth.actorUserId,
      command: MOBILE_ASSISTANT_COMMAND.SMS_LIST,
      payload: livePayload,
      deviceId: parsedQuery.value.deviceId ?? null,
      timeoutMs,
      allowCached: false,
      dispatchWakePush: dispatchMobileAssistantWakePush,
    });

    if (invokeOutcome.body.ok) {
      const items = normalizeLivePulledSmsMessages(invokeOutcome.body.data, Date.now());
      if (items.length > 0 && invokeOutcome.body.deviceId) {
        const settings = await getSmsFilterSettings(c.env.DB, auth.actorUserId, invokeOutcome.body.deviceId);
        const effectiveConfig = parsedQuery.value.includeOtp
          ? { ...settings.effectiveConfig, blockOtp: false }
          : settings.effectiveConfig;
        const backfill = await ingestSmsItems({
          db: c.env.DB,
          userId: auth.actorUserId,
          source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PULL,
          deviceId: invokeOutcome.body.deviceId,
          deviceName: invokeOutcome.body.deviceName ?? null,
          items,
          filterConfig: effectiveConfig,
          // Read-triggered backfill must not spam automation rules for historical SMS.
          dispatchRules: false,
        });
        liveSyncedCount = backfill.accepted;
      }
      liveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.SYNCED;
    } else if (invokeOutcome.body.errorCode === MOBILE_ASSISTANT_ERROR.NO_DEVICE_REGISTERED) {
      liveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.NO_DEVICE;
      liveSyncError = invokeOutcome.body.error;
    } else if (invokeOutcome.body.errorCode === MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED) {
      liveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.CAPABILITY_DISABLED;
      liveSyncError = invokeOutcome.body.error;
    } else if (invokeOutcome.body.errorCode === MOBILE_ASSISTANT_ERROR.DEVICE_TIMEOUT) {
      liveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.TIMEOUT;
      liveSyncError = invokeOutcome.body.error;
    } else {
      liveSyncStatus = MOBILE_ASSISTANT_SMS_LIVE_SYNC_STATUS.FAILED;
      liveSyncError = invokeOutcome.body.error;
    }
  }

  const { messages, nextAfterSeq } = await listSmsMessages(c.env.DB, auth.actorUserId, parsedQuery.value);
  return c.json({
    ok: true,
    messages,
    nextAfterSeq,
    liveSyncStatus,
    liveSyncedCount,
    ...(liveSyncError ? { liveSyncError } : {}),
  });
});

mobileAssistantSmsRoutes.delete(MOBILE_ASSISTANT_SMS_SUBPATH.MESSAGE_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const messageId = normalizeSmsId(c.req.param('id'));
  if (!messageId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid message id' }, 400);
  }

  const deleted = await deleteSmsMessage(
    c.env.DB,
    auth.actorUserId,
    messageId,
    resolveMobileAssistantSmsBlobStorage(c.env),
  );
  if (!deleted) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'message not found' }, 404);
  }
  return c.json({ ok: true, id: messageId });
});

mobileAssistantSmsRoutes.delete(MOBILE_ASSISTANT_SMS_SUBPATH.MESSAGES, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const deviceField = normalizeSmsOptionalDeviceId(c.req.query('deviceId'));
  if (!deviceField.ok) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid deviceId' }, 400);
  }
  const rawWebhookId = c.req.query('webhookId');
  const webhookId = rawWebhookId ? normalizeSmsId(rawWebhookId) : null;
  if (rawWebhookId && !webhookId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid webhookId' }, 400);
  }
  const rawBeforeMs = c.req.query('beforeMs');
  let beforeMs: number | null = null;
  if (rawBeforeMs !== undefined && rawBeforeMs !== '') {
    const num = Number(rawBeforeMs);
    if (!Number.isFinite(num) || num < 0) {
      return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid beforeMs' }, 400);
    }
    beforeMs = Math.trunc(num);
  }

  await clearSmsMessages(
    c.env.DB,
    auth.actorUserId,
    {
      deviceId: deviceField.value ?? null,
      webhookId,
      beforeMs,
    },
    resolveMobileAssistantSmsBlobStorage(c.env),
  );
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Optional generic SMS automation rules CRUD (human owner only)
// ---------------------------------------------------------------------------

mobileAssistantSmsRoutes.get(MOBILE_ASSISTANT_SMS_SUBPATH.RULES, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const rules = await listSmsRules(c.env.DB, auth.actorUserId);
  return c.json({ ok: true, rules });
});

mobileAssistantSmsRoutes.post(MOBILE_ASSISTANT_SMS_SUBPATH.RULES, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await createSmsRule(c.env.DB, auth.actorUserId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, rule: result.value }, 201);
});

mobileAssistantSmsRoutes.patch(MOBILE_ASSISTANT_SMS_SUBPATH.RULE_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const ruleId = normalizeSmsId(c.req.param('id'));
  if (!ruleId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid rule id' }, 400);
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid JSON body' }, 400);
  }

  const result = await updateSmsRule(c.env.DB, auth.actorUserId, ruleId, body);
  if (!result.ok) {
    return c.json({ ok: false, errorCode: result.errorCode, error: result.error }, result.status);
  }
  return c.json({ ok: true, rule: result.value });
});

mobileAssistantSmsRoutes.delete(MOBILE_ASSISTANT_SMS_SUBPATH.RULE_BY_ID, requireAuth(), async (c) => {
  const auth = await resolveOwnerAuthority(c, false);
  if (!auth.ok) return auth.response;

  const ruleId = normalizeSmsId(c.req.param('id'));
  if (!ruleId) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST, error: 'invalid rule id' }, 400);
  }

  const deleted = await deleteSmsRule(c.env.DB, auth.actorUserId, ruleId);
  if (!deleted) {
    return c.json({ ok: false, errorCode: MOBILE_ASSISTANT_ERROR.NOT_FOUND, error: 'rule not found' }, 404);
  }
  return c.json({ ok: true, id: ruleId });
});
