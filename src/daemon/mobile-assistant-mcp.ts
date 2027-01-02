import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeClientTimezone } from '../../shared/client-timezone.js';
import {
  MOBILE_ASSISTANT_ALARM_ACTION,
  MOBILE_ASSISTANT_ALARM_FALLBACK_KIND,
  MOBILE_ASSISTANT_ALARM_KIND,
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_CALENDAR_ACTION,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_LIMITS,
  MOBILE_ASSISTANT_MCP_TOOLS,
  MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST,
  buildAlarmFallbackCalendarEventPayload,
  buildAlarmFallbackReminderPayload,
  buildMobileAssistantSessionDeepLink,
  isMobileAssistantAlarmFallbackError,
  normalizeMobileAssistantDeepLinkUrl,
  type MobileAssistantCommand,
  type MobileAssistantMcpToolName,
} from '../../shared/mobile-assistant.js';
import {
  MOBILE_ASSISTANT_SMS_API_PATH,
  MOBILE_ASSISTANT_SMS_LIMITS,
  MOBILE_ASSISTANT_EVENT_CATEGORY_LIST,
  MOBILE_ASSISTANT_SMS_READ_SOURCE_LIST,
  clampSmsAttachmentFilename,
  normalizeSmsAttachmentId,
} from '../../shared/mobile-assistant-sms.js';
import {
  MOBILE_ASSISTANT_ACTION_API_PATH,
  MOBILE_ASSISTANT_ACTION_DELIVERY_LIST,
  MOBILE_ASSISTANT_ACTION_LIMITS,
  MOBILE_ASSISTANT_ACTION_STATUS_LIST,
  MOBILE_ASSISTANT_ACTION_TYPE_LIST,
  normalizeMobileAssistantActionId,
} from '../../shared/mobile-assistant-actions.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import { imcodesHomeDir } from './hook-port.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import {
  isSharedMachineAuthorityInvalidationResponse,
  resolveDaemonServerAuthHeaders,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';

type ToolResult = Record<string, unknown>;
type ToolHandler = (input?: unknown) => Promise<ToolResult>;

export interface MobileAssistantEndpoint {
  serverId: string;
  workerUrl: string;
  token: string;
}

export interface MobileAssistantClientOptions {
  endpoint?: MobileAssistantEndpoint | null;
  fetchImpl?: typeof fetch;
  imcodesHome?: string;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
}

export interface MobileAssistantMcpToolDeps {
  mobileAssistantClientOptions?: MobileAssistantClientOptions;
}

const ALARM_ACTIONS = [
  MOBILE_ASSISTANT_ALARM_ACTION.LIST,
  MOBILE_ASSISTANT_ALARM_ACTION.CREATE,
  MOBILE_ASSISTANT_ALARM_ACTION.CANCEL,
] as const;

const ALARM_KINDS = [
  MOBILE_ASSISTANT_ALARM_KIND.FIXED,
  MOBILE_ASSISTANT_ALARM_KIND.RELATIVE,
  MOBILE_ASSISTANT_ALARM_KIND.COUNTDOWN,
] as const;

const CALENDAR_ACTIONS = [
  MOBILE_ASSISTANT_CALENDAR_ACTION.LIST_EVENTS,
  MOBILE_ASSISTANT_CALENDAR_ACTION.CREATE_EVENT,
  MOBILE_ASSISTANT_CALENDAR_ACTION.UPDATE_EVENT,
  MOBILE_ASSISTANT_CALENDAR_ACTION.DELETE_EVENT,
  MOBILE_ASSISTANT_CALENDAR_ACTION.LIST_REMINDERS,
  MOBILE_ASSISTANT_CALENDAR_ACTION.CREATE_REMINDER,
  MOBILE_ASSISTANT_CALENDAR_ACTION.COMPLETE_REMINDER,
  MOBILE_ASSISTANT_CALENDAR_ACTION.DELETE_REMINDER,
] as const;

// Keep descriptions concise to preserve the static_full MCP surface budget.
const descriptions: Readonly<Record<MobileAssistantMcpToolName, string>> = {
  [MOBILE_ASSISTANT_MCP_TOOLS.STATUS]: 'List phones & capabilities.',
  [MOBILE_ASSISTANT_MCP_TOOLS.LOCATION_GET]: 'Get phone location (cached on timeout).',
  [MOBILE_ASSISTANT_MCP_TOOLS.ALARM_MANAGE]: 'User loud alarm/timer (not AI cron).',
  [MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]: 'User calendar/reminders (not AI cron).',
  [MOBILE_ASSISTANT_MCP_TOOLS.SMS_READ]: 'Read inbox or download attachment.',
  [MOBILE_ASSISTANT_MCP_TOOLS.ACTION_TRIGGER]: 'Trigger authorized phone action (push_tap/queue).',
};

const commonFields = {
  deviceId: z.string().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_DEVICE_ID_CHARS).optional(),
  timeoutMs: z.number().int().min(MOBILE_ASSISTANT_LIMITS.MIN_TIMEOUT_MS).max(MOBILE_ASSISTANT_LIMITS.MAX_TIMEOUT_MS).optional(),
};

const schemas: Record<MobileAssistantMcpToolName, z.ZodTypeAny> = {
  [MOBILE_ASSISTANT_MCP_TOOLS.STATUS]: z.strictObject({
    deviceId: commonFields.deviceId,
  }),
  [MOBILE_ASSISTANT_MCP_TOOLS.LOCATION_GET]: z.strictObject({
    ...commonFields,
    allowCached: z.boolean().optional(),
  }),
  [MOBILE_ASSISTANT_MCP_TOOLS.ALARM_MANAGE]: z.strictObject({
    ...commonFields,
    action: z.enum(ALARM_ACTIONS),
    id: z.string().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_ITEM_ID_CHARS).optional(),
    label: z.string().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_LABEL_CHARS).optional(),
    kind: z.enum(ALARM_KINDS).optional(),
    hour: z.number().int().min(0).max(23).optional(),
    minute: z.number().int().min(0).max(59).optional(),
    weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
    durationSeconds: z.number().int().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_COUNTDOWN_SECONDS).optional(),
    fireAtMs: z.number().int().safe().nonnegative().optional(),
    timeZone: z.string().min(1).max(64).optional(),
    url: z.string().max(MOBILE_ASSISTANT_LIMITS.MAX_URL_CHARS).optional(),
  }),
  [MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]: z.strictObject({
    ...commonFields,
    action: z.enum(CALENDAR_ACTIONS),
    id: z.string().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_ITEM_ID_CHARS).optional(),
    title: z.string().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_TITLE_CHARS).optional(),
    startIso: z.string().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_ISO_CHARS).optional(),
    endIso: z.string().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_ISO_CHARS).optional(),
    allDay: z.boolean().optional(),
    location: z.string().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_LOCATION_TEXT_CHARS).optional(),
    notes: z.string().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_NOTES_CHARS).optional(),
    url: z.string().max(MOBILE_ASSISTANT_LIMITS.MAX_URL_CHARS).optional(),
    alarmOffsetMinutes: z.number().int().min(-MOBILE_ASSISTANT_LIMITS.MAX_ALARM_OFFSET_MINUTES).max(MOBILE_ASSISTANT_LIMITS.MAX_ALARM_OFFSET_MINUTES).optional(),
    dueIso: z.string().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_ISO_CHARS).optional(),
    priority: z.number().int().min(0).max(MOBILE_ASSISTANT_LIMITS.MAX_PRIORITY).optional(),
    completed: z.boolean().optional(),
    includeCompleted: z.boolean().optional(),
    limit: z.number().int().min(1).max(MOBILE_ASSISTANT_LIMITS.MAX_LIST_LIMIT).optional(),
  }),
  [MOBILE_ASSISTANT_MCP_TOOLS.SMS_READ]: z.strictObject({
    ...commonFields,
    source: z.enum(MOBILE_ASSISTANT_SMS_READ_SOURCE_LIST as readonly ['all', 'cloud', 'device']).optional(),
    category: z.enum(MOBILE_ASSISTANT_EVENT_CATEGORY_LIST as readonly ['sms', 'email', 'transaction', 'app_notification', 'shortcut_event', 'webhook']).optional(),
    sender: z.string().min(1).max(MOBILE_ASSISTANT_SMS_LIMITS.MAX_SENDER_CHARS).optional(),
    query: z.string().min(1).max(MOBILE_ASSISTANT_SMS_LIMITS.MAX_QUERY_CHARS).optional(),
    sinceMs: z.number().int().nonnegative().optional(),
    untilMs: z.number().int().nonnegative().optional(),
    afterSeq: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(MOBILE_ASSISTANT_SMS_LIMITS.MAX_LIST_LIMIT).optional(),
    syncLive: z.boolean().optional(),
    attachmentId: z.string().min(1).max(MOBILE_ASSISTANT_SMS_LIMITS.MAX_ID_CHARS).optional(),
  }),
  [MOBILE_ASSISTANT_MCP_TOOLS.ACTION_TRIGGER]: z.strictObject({
    action: z.enum(['trigger', 'list', 'cancel', 'settings'] as const),
    id: z.string().min(1).max(MOBILE_ASSISTANT_ACTION_LIMITS.MAX_ID_CHARS).optional(),
    deviceId: commonFields.deviceId,
    actionType: z.enum(MOBILE_ASSISTANT_ACTION_TYPE_LIST as readonly [
      'run_shortcut',
      'open_navigation',
      'dial_phone',
      'compose_sms',
      'compose_email',
      'open_url',
      'copy_clipboard',
      'android_broadcast',
    ]).optional(),
    delivery: z.enum(MOBILE_ASSISTANT_ACTION_DELIVERY_LIST as readonly ['push_tap', 'queue']).optional(),
    title: z.string().min(1).max(MOBILE_ASSISTANT_ACTION_LIMITS.MAX_TITLE_CHARS).optional(),
    body: z.string().max(MOBILE_ASSISTANT_ACTION_LIMITS.MAX_BODY_CHARS).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    tag: z.string().min(1).max(MOBILE_ASSISTANT_ACTION_LIMITS.MAX_TAG_CHARS).optional(),
    ttlSeconds: z.number().int().min(MOBILE_ASSISTANT_ACTION_LIMITS.MIN_TTL_SECONDS).max(MOBILE_ASSISTANT_ACTION_LIMITS.MAX_TTL_SECONDS).optional(),
    status: z.enum(MOBILE_ASSISTANT_ACTION_STATUS_LIST as readonly [
      'pending',
      'queued',
      'claimed',
      'executed',
      'failed',
      'cancelled',
      'expired',
    ]).optional(),
    limit: z.number().int().min(1).max(MOBILE_ASSISTANT_ACTION_LIMITS.MAX_LIST_LIMIT).optional(),
  }),
};

async function loadBoundEndpoint(): Promise<MobileAssistantEndpoint | null> {
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    const creds = await loadCredentials();
    if (!creds?.serverId || !creds.workerUrl || !creds.token) return null;
    return { serverId: creds.serverId, workerUrl: creds.workerUrl, token: creds.token };
  } catch {
    return null;
  }
}

async function resolveEndpoint(options: MobileAssistantClientOptions): Promise<MobileAssistantEndpoint | null> {
  if (options.endpoint !== undefined) return options.endpoint;
  return loadBoundEndpoint();
}

function buildStickyUrl(endpoint: MobileAssistantEndpoint, method: DaemonHttpMethod, path: string): string {
  const base = endpoint.workerUrl.replace(/\/+$/, '');
  const sep = path.includes('?') ? '&' : '?';
  return daemonApiUrl(base, method, `${path}${sep}serverId=${encodeURIComponent(endpoint.serverId)}`);
}

async function mobileAssistantHttpRequest(
  method: DaemonHttpMethod,
  path: string,
  body: Record<string, unknown> | undefined,
  options: MobileAssistantClientOptions,
  timeoutMs = MOBILE_ASSISTANT_LIMITS.DEFAULT_TIMEOUT_MS + 5_000,
): Promise<ToolResult> {
  const endpoint = await resolveEndpoint(options);
  if (!endpoint?.serverId || !endpoint.workerUrl || !endpoint.token) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      message: 'mobile assistant MCP requires a bound daemon server credential',
    };
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const url = buildStickyUrl(endpoint, method, path);

  try {
    return await withSharedMachineAuthorityRetry<ToolResult>(options, async (authority) => {
      const authHeaders = await resolveDaemonServerAuthHeaders(
        authority !== null || options.loadSharedMachineAuthority
          ? { ...endpoint, sharedMachineAuthority: authority }
          : endpoint,
      );
      const headers: Record<string, string> = {
        ...authHeaders,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(5_000, timeoutMs));
      timer.unref?.();
      try {
        const res = await fetchFn(url, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: controller.signal,
        });
        const parsed = await res.json().catch(() => null) as Record<string, unknown> | null;
        if (!res.ok) {
          return {
            result: {
              status: 'error',
              reason: res.status === 400
                ? MCP_ERROR_REASONS.VALIDATION_FAILED
                : res.status === 401 || res.status === 403
                  ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
                  : MCP_ERROR_REASONS.INTERNAL_ERROR,
              ...(typeof parsed?.errorCode === 'string' ? { errorCode: parsed.errorCode } : {}),
              ...(typeof parsed?.deviceId === 'string' ? { deviceId: parsed.deviceId } : {}),
              ...(typeof parsed?.deviceName === 'string' ? { deviceName: parsed.deviceName } : {}),
              ...(typeof parsed?.timeZone === 'string' ? { timeZone: parsed.timeZone } : {}),
              ...(parsed?.fallbackTargets && typeof parsed.fallbackTargets === 'object' && !Array.isArray(parsed.fallbackTargets)
                ? { fallbackTargets: parsed.fallbackTargets }
                : {}),
              message: sanitizeMcpErrorMessage(
                typeof parsed?.error === 'string' ? parsed.error : `HTTP ${res.status}`,
              ),
            },
            authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(res, parsed),
          };
        }
        if (parsed && parsed.ok === false) {
          return {
            result: {
              status: 'error',
              reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
              ...(typeof parsed.errorCode === 'string' ? { errorCode: parsed.errorCode } : {}),
              ...(typeof parsed.deviceId === 'string' ? { deviceId: parsed.deviceId } : {}),
              ...(typeof parsed.deviceName === 'string' ? { deviceName: parsed.deviceName } : {}),
              ...(typeof parsed.timeZone === 'string' ? { timeZone: parsed.timeZone } : {}),
              ...(parsed.fallbackTargets && typeof parsed.fallbackTargets === 'object' && !Array.isArray(parsed.fallbackTargets)
                ? { fallbackTargets: parsed.fallbackTargets }
                : {}),
              message: sanitizeMcpErrorMessage(
                typeof parsed.error === 'string' ? parsed.error : 'mobile assistant request failed',
              ),
            },
            authorityInvalidated: false,
          };
        }
        return {
          result: { status: 'ok', ...(parsed ?? {}) },
          authorityInvalidated: false,
        };
      } finally {
        clearTimeout(timer);
      }
    });
  } catch (err) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
      message: sanitizeMcpErrorMessage(err instanceof Error ? err.message : String(err)),
    };
  }
}

function parseFilenameFromContentDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"(.*)"$/, '$1'));
    } catch {
      // Fall through to plain filename token.
    }
  }
  const plainMatch = /filename\s*=\s*"((?:\\.|[^"\\])*)"|filename\s*=\s*([^;\s]+)/i.exec(header);
  const raw = plainMatch?.[1]?.replace(/\\(.)/g, '$1') ?? plainMatch?.[2];
  return raw && raw.trim() ? raw.trim() : fallback;
}

async function readBoundedResponseBytes(
  res: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<Buffer> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      controller.abort('attachment_too_large');
      await res.body?.cancel?.('attachment_too_large').catch(() => {});
      throw new Error(`attachment exceeds max ${maxBytes} bytes`);
    }
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`attachment exceeds max ${maxBytes} bytes`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        controller.abort('attachment_too_large');
        await reader.cancel('attachment_too_large').catch(() => {});
        throw new Error(`attachment exceeds max ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}

async function downloadSmsAttachmentToLocal(
  rawAttachmentId: unknown,
  options: MobileAssistantClientOptions,
  timeoutMs: number,
): Promise<ToolResult> {
  const attachmentId = normalizeSmsAttachmentId(rawAttachmentId);
  if (!attachmentId) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      message: 'invalid attachmentId',
    };
  }
  const endpoint = await resolveEndpoint(options);
  if (!endpoint?.serverId || !endpoint.workerUrl || !endpoint.token) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      message: 'mobile assistant MCP requires a bound daemon server credential',
    };
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const apiPath = MOBILE_ASSISTANT_SMS_API_PATH.attachmentById(attachmentId);
  const url = buildStickyUrl(endpoint, 'GET', apiPath);

  try {
    return await withSharedMachineAuthorityRetry<ToolResult>(options, async (authority) => {
      const authHeaders = await resolveDaemonServerAuthHeaders(
        authority !== null || options.loadSharedMachineAuthority
          ? { ...endpoint, sharedMachineAuthority: authority }
          : endpoint,
      );
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(5_000, timeoutMs));
      timer.unref?.();
      try {
        const res = await fetchFn(url, {
          method: 'GET',
          headers: authHeaders,
          signal: controller.signal,
        });
        if (!res.ok) {
          const parsed = await res.json().catch(() => null) as Record<string, unknown> | null;
          return {
            result: {
              status: 'error',
              reason: res.status === 400
                ? MCP_ERROR_REASONS.VALIDATION_FAILED
                : res.status === 401 || res.status === 403
                  ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
                  : MCP_ERROR_REASONS.INTERNAL_ERROR,
              ...(typeof parsed?.errorCode === 'string' ? { errorCode: parsed.errorCode } : {}),
              message: sanitizeMcpErrorMessage(
                typeof parsed?.error === 'string' ? parsed.error : `HTTP ${res.status}`,
              ),
            },
            authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(res, parsed),
          };
        }

        const bytes = await readBoundedResponseBytes(
          res,
          MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENT_BYTES,
          controller,
        );
        const rawFilename = parseFilenameFromContentDisposition(
          res.headers.get('content-disposition'),
          attachmentId,
        );
        const safeFilename = clampSmsAttachmentFilename(rawFilename);
        const mimeType = res.headers.get('content-type')?.trim() || 'application/octet-stream';

        const baseDir = path.resolve(options.imcodesHome ?? imcodesHomeDir(), 'uploads', 'mobile-sms');
        const targetDir = path.resolve(baseDir, attachmentId);
        const localPath = path.resolve(targetDir, safeFilename);
        const basePrefix = `${baseDir}${path.sep}`;
        const targetPrefix = `${targetDir}${path.sep}`;
        if (!targetDir.startsWith(basePrefix) || !localPath.startsWith(targetPrefix)) {
          return {
            result: {
              status: 'error',
              reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
              message: 'invalid attachment path',
            },
            authorityInvalidated: false,
          };
        }

        await fs.mkdir(targetDir, { recursive: true });
        // Use a short independent temp filename so valid near-255-byte UTF-8 filenames never hit ENAMETOOLONG.
        const tmpPath = path.resolve(targetDir, `.tmp-${crypto.randomBytes(8).toString('hex')}`);
        if (!tmpPath.startsWith(targetPrefix)) {
          return {
            result: {
              status: 'error',
              reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
              message: 'invalid temp path',
            },
            authorityInvalidated: false,
          };
        }
        try {
          await fs.writeFile(tmpPath, bytes, { mode: 0o600 });
          await fs.rename(tmpPath, localPath);
        } catch (writeErr) {
          await fs.unlink(tmpPath).catch(() => undefined);
          throw writeErr;
        }

        return {
          result: {
            status: 'ok',
            ok: true,
            attachment: {
              id: attachmentId,
              filename: safeFilename,
              mimeType,
              sizeBytes: bytes.byteLength,
              localPath,
            },
          },
          authorityInvalidated: false,
        };
      } finally {
        clearTimeout(timer);
      }
    });
  } catch (err) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
      message: sanitizeMcpErrorMessage(err instanceof Error ? err.message : String(err)),
    };
  }
}

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

function pickDefined(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function invokeCommand(
  command: MobileAssistantCommand,
  payload: Record<string, unknown>,
  args: Record<string, unknown>,
  options: MobileAssistantClientOptions,
  extra?: Record<string, unknown>,
): Promise<ToolResult> {
  const timeoutMs = typeof args.timeoutMs === 'number'
    ? args.timeoutMs
    : MOBILE_ASSISTANT_LIMITS.DEFAULT_TIMEOUT_MS;
  return mobileAssistantHttpRequest(
    'POST',
    MOBILE_ASSISTANT_API_PATH.INVOKE,
    {
      command,
      payload,
      ...(typeof args.deviceId === 'string' ? { deviceId: args.deviceId } : {}),
      timeoutMs,
      ...(extra ?? {}),
    },
    options,
    timeoutMs + 5_000,
  );
}

export function createMobileAssistantMcpToolHandlers(
  caller: McpRuntimeCaller,
  deps: MobileAssistantMcpToolDeps = {},
): Record<MobileAssistantMcpToolName, ToolHandler> {
  const options = deps.mobileAssistantClientOptions ?? {};
  const defaultSessionUrl = buildMobileAssistantSessionDeepLink({
    serverId: caller.serverId,
    sessionName: caller.sessionName,
  });

  const applyValidatedPayloadUrl = (
    payload: Record<string, unknown>,
    opts: { defaultUrl?: string | null; allowClear?: boolean },
  ): ToolResult | null => {
    if (payload.url === undefined) {
      if (opts.defaultUrl) payload.url = opts.defaultUrl;
      return null;
    }
    if (opts.allowClear && (payload.url === null || payload.url === '')) {
      payload.url = '';
      return null;
    }
    const valid = normalizeMobileAssistantDeepLinkUrl(payload.url);
    if (!valid) {
      return { status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: 'invalid url' };
    }
    payload.url = valid;
    return null;
  };

  const handlers: Record<MobileAssistantMcpToolName, ToolHandler> = {
    [MOBILE_ASSISTANT_MCP_TOOLS.STATUS]: async (input) => {
      const args = asRecord(input);
      const res = await mobileAssistantHttpRequest('GET', MOBILE_ASSISTANT_API_PATH.DEVICES, undefined, options);
      if (res.status === 'ok' && typeof args.deviceId === 'string' && Array.isArray(res.devices)) {
        return {
          ...res,
          devices: res.devices.filter((d) => (d as { deviceId?: string })?.deviceId === args.deviceId),
        };
      }
      return res;
    },

    [MOBILE_ASSISTANT_MCP_TOOLS.LOCATION_GET]: async (input) => {
      const args = asRecord(input);
      return invokeCommand(
        MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT,
        {},
        args,
        options,
        typeof args.allowCached === 'boolean' ? { allowCached: args.allowCached } : undefined,
      );
    },

    [MOBILE_ASSISTANT_MCP_TOOLS.ALARM_MANAGE]: async (input) => {
      const args = asRecord(input);
      switch (args.action) {
        case MOBILE_ASSISTANT_ALARM_ACTION.LIST:
          return invokeCommand(MOBILE_ASSISTANT_COMMAND.ALARM_LIST, {}, args, options);
        case MOBILE_ASSISTANT_ALARM_ACTION.CREATE: {
          const explicitTimeZone = args.timeZone !== undefined ? normalizeClientTimezone(args.timeZone) : null;
          if (args.timeZone !== undefined && !explicitTimeZone) {
            return { status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: 'invalid timeZone' };
          }
          const payload = pickDefined(args, ['label', 'kind', 'hour', 'minute', 'weekdays', 'durationSeconds', 'fireAtMs', 'url']);
          const urlError = applyValidatedPayloadUrl(payload, { defaultUrl: defaultSessionUrl });
          if (urlError) return urlError;
          const alarmRes = await invokeCommand(
            MOBILE_ASSISTANT_COMMAND.ALARM_CREATE,
            payload,
            args,
            options,
          );
          if (alarmRes.status === 'ok' || !isMobileAssistantAlarmFallbackError(alarmRes.errorCode)) {
            return alarmRes;
          }

          const fallbackReason = String(alarmRes.errorCode);
          const hasExplicitDeviceId = typeof args.deviceId === 'string';
          const fallbackTargets = asRecord(alarmRes.fallbackTargets);
          const hasPerKindTargets = !hasExplicitDeviceId && Object.keys(fallbackTargets).length > 0;
          const resolveFallbackTarget = (
            kind: 'reminder' | 'calendar_event',
          ): { invokeArgs: Record<string, unknown>; timeZone: string | null } => {
            const baseArgs: Record<string, unknown> = { ...args };
            delete baseArgs.timeZone;
            if (hasExplicitDeviceId) {
              return {
                invokeArgs: baseArgs,
                timeZone: explicitTimeZone ?? normalizeClientTimezone(alarmRes.timeZone),
              };
            }
            if (hasPerKindTargets) {
              const target = asRecord(fallbackTargets[kind]);
              const targetDeviceId = typeof target.deviceId === 'string' ? target.deviceId : undefined;
              const targetTz = explicitTimeZone
                ?? normalizeClientTimezone(target.timeZone)
                ?? (kind === MOBILE_ASSISTANT_ALARM_FALLBACK_KIND.REMINDER
                  ? normalizeClientTimezone(alarmRes.timeZone)
                  : null);
              return {
                invokeArgs: targetDeviceId ? { ...baseArgs, deviceId: targetDeviceId } : baseArgs,
                timeZone: targetTz,
              };
            }
            const fallbackDeviceId = typeof alarmRes.deviceId === 'string' ? alarmRes.deviceId : undefined;
            return {
              invokeArgs: fallbackDeviceId ? { ...baseArgs, deviceId: fallbackDeviceId } : baseArgs,
              timeZone: explicitTimeZone ?? normalizeClientTimezone(alarmRes.timeZone),
            };
          };
          const fallbackAttempted: string[] = [];
          const fallbackErrors: Array<{ kind: string; errorCode?: string; message: string }> = [];

          const buildCombinedFailure = (): ToolResult => {
            const parts = [
              `alarm failed (${fallbackReason}: ${String(alarmRes.message ?? '')})`,
              ...fallbackErrors.map((entry) => `${entry.kind} failed (${entry.errorCode ?? 'error'}: ${entry.message})`),
            ];
            return {
              ...alarmRes,
              fallbackApplied: false,
              fallbackAttempted,
              fallbackErrors,
              message: sanitizeMcpErrorMessage(parts.join('; ')),
            };
          };

          const fallbackNowMs = Date.now();
          const reminderTarget = resolveFallbackTarget(MOBILE_ASSISTANT_ALARM_FALLBACK_KIND.REMINDER);
          const isRelativeAlarm =
            payload.fireAtMs === undefined
            && payload.durationSeconds === undefined
            && payload.hour !== undefined
            && payload.minute !== undefined;
          const reminderPayload = buildAlarmFallbackReminderPayload(payload, {
            nowMs: fallbackNowMs,
            fallbackReason,
            timeZone: reminderTarget.timeZone,
          });
          let shouldTryCalendar = false;
          if (!reminderPayload) {
            fallbackErrors.push({
              kind: MOBILE_ASSISTANT_ALARM_FALLBACK_KIND.REMINDER,
              errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
              message: isRelativeAlarm && !reminderTarget.timeZone
                ? 'target device timezone is unavailable for relative alarm fallback; retry with timeZone, fireAtMs, or durationSeconds'
                : 'could not compute fallback schedule from alarm payload',
            });
            // When separate per-kind targets exist (e.g. calendar target has a known timezone while reminder target does not),
            // still attempt the calendar target if the alarm was never dispatched.
            shouldTryCalendar = hasPerKindTargets && isRelativeAlarm && !reminderTarget.timeZone;
            if (!shouldTryCalendar) {
              return buildCombinedFailure();
            }
          } else {
            fallbackAttempted.push(MOBILE_ASSISTANT_ALARM_FALLBACK_KIND.REMINDER);
            const remRes = await invokeCommand(
              MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE,
              reminderPayload,
              reminderTarget.invokeArgs,
              options,
            );
            if (remRes.status === 'ok') {
              return {
                ...remRes,
                fallbackApplied: true,
                fallbackKind: MOBILE_ASSISTANT_ALARM_FALLBACK_KIND.REMINDER,
                fallbackFrom: 'alarm',
                fallbackReason,
                originalError: alarmRes.message,
              };
            }
            fallbackErrors.push({
              kind: MOBILE_ASSISTANT_ALARM_FALLBACK_KIND.REMINDER,
              ...(typeof remRes.errorCode === 'string' ? { errorCode: remRes.errorCode } : {}),
              message: String(remRes.message ?? 'reminder creation failed'),
            });

            // Never cascade to calendar on timeout, validation, or other non-fallback errors.
            if (!isMobileAssistantAlarmFallbackError(remRes.errorCode)) {
              return buildCombinedFailure();
            }
            shouldTryCalendar = true;
          }

          if (!shouldTryCalendar) {
            return buildCombinedFailure();
          }

          const calendarTarget = resolveFallbackTarget(MOBILE_ASSISTANT_ALARM_FALLBACK_KIND.CALENDAR_EVENT);
          const calendarPayload = buildAlarmFallbackCalendarEventPayload(payload, {
            nowMs: fallbackNowMs,
            fallbackReason,
            timeZone: calendarTarget.timeZone,
          });
          if (!calendarPayload) {
            fallbackErrors.push({
              kind: MOBILE_ASSISTANT_ALARM_FALLBACK_KIND.CALENDAR_EVENT,
              errorCode: MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
              message: isRelativeAlarm && !calendarTarget.timeZone
                ? 'target device timezone is unavailable for relative alarm fallback; retry with timeZone, fireAtMs, or durationSeconds'
                : 'could not compute fallback schedule from alarm payload',
            });
            return buildCombinedFailure();
          }

          fallbackAttempted.push(MOBILE_ASSISTANT_ALARM_FALLBACK_KIND.CALENDAR_EVENT);
          const calRes = await invokeCommand(
            MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT,
            calendarPayload,
            calendarTarget.invokeArgs,
            options,
          );
          if (calRes.status === 'ok') {
            return {
              ...calRes,
              fallbackApplied: true,
              fallbackKind: MOBILE_ASSISTANT_ALARM_FALLBACK_KIND.CALENDAR_EVENT,
              fallbackFrom: 'alarm',
              fallbackReason,
              originalError: alarmRes.message,
            };
          }
          fallbackErrors.push({
            kind: MOBILE_ASSISTANT_ALARM_FALLBACK_KIND.CALENDAR_EVENT,
            ...(typeof calRes.errorCode === 'string' ? { errorCode: calRes.errorCode } : {}),
            message: String(calRes.message ?? 'calendar event creation failed'),
          });
          return buildCombinedFailure();
        }
        case MOBILE_ASSISTANT_ALARM_ACTION.CANCEL:
          return invokeCommand(MOBILE_ASSISTANT_COMMAND.ALARM_CANCEL, pickDefined(args, ['id']), args, options);
        default:
          return { status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: 'invalid alarm action' };
      }
    },

    [MOBILE_ASSISTANT_MCP_TOOLS.CALENDAR_MANAGE]: async (input) => {
      const args = asRecord(input);
      switch (args.action) {
        case MOBILE_ASSISTANT_CALENDAR_ACTION.LIST_EVENTS:
          return invokeCommand(
            MOBILE_ASSISTANT_COMMAND.CALENDAR_LIST_EVENTS,
            pickDefined(args, ['startIso', 'endIso', 'limit']),
            args,
            options,
          );
        case MOBILE_ASSISTANT_CALENDAR_ACTION.CREATE_EVENT: {
          const payload = pickDefined(args, ['title', 'startIso', 'endIso', 'allDay', 'location', 'notes', 'alarmOffsetMinutes', 'url']);
          const urlError = applyValidatedPayloadUrl(payload, { defaultUrl: defaultSessionUrl });
          if (urlError) return urlError;
          return invokeCommand(
            MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT,
            payload,
            args,
            options,
          );
        }
        case MOBILE_ASSISTANT_CALENDAR_ACTION.UPDATE_EVENT: {
          const payload = pickDefined(args, ['id', 'title', 'startIso', 'endIso', 'allDay', 'location', 'notes', 'alarmOffsetMinutes', 'url']);
          const urlError = applyValidatedPayloadUrl(payload, { allowClear: true });
          if (urlError) return urlError;
          return invokeCommand(
            MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT,
            payload,
            args,
            options,
          );
        }
        case MOBILE_ASSISTANT_CALENDAR_ACTION.DELETE_EVENT:
          return invokeCommand(MOBILE_ASSISTANT_COMMAND.CALENDAR_DELETE_EVENT, pickDefined(args, ['id']), args, options);
        case MOBILE_ASSISTANT_CALENDAR_ACTION.LIST_REMINDERS:
          return invokeCommand(
            MOBILE_ASSISTANT_COMMAND.REMINDERS_LIST,
            pickDefined(args, ['includeCompleted', 'limit']),
            args,
            options,
          );
        case MOBILE_ASSISTANT_CALENDAR_ACTION.CREATE_REMINDER: {
          const payload = pickDefined(args, ['title', 'dueIso', 'priority', 'notes', 'url']);
          const urlError = applyValidatedPayloadUrl(payload, { defaultUrl: defaultSessionUrl });
          if (urlError) return urlError;
          return invokeCommand(
            MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE,
            payload,
            args,
            options,
          );
        }
        case MOBILE_ASSISTANT_CALENDAR_ACTION.COMPLETE_REMINDER:
          return invokeCommand(
            MOBILE_ASSISTANT_COMMAND.REMINDERS_COMPLETE,
            pickDefined(args, ['id', 'completed']),
            args,
            options,
          );
        case MOBILE_ASSISTANT_CALENDAR_ACTION.DELETE_REMINDER:
          return invokeCommand(MOBILE_ASSISTANT_COMMAND.REMINDERS_DELETE, pickDefined(args, ['id']), args, options);
        default:
          return { status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: 'invalid calendar action' };
      }
    },

    [MOBILE_ASSISTANT_MCP_TOOLS.SMS_READ]: async (input) => {
      const args = asRecord(input);
      const timeoutMs = typeof args.timeoutMs === 'number'
        ? args.timeoutMs + 5_000
        : MOBILE_ASSISTANT_LIMITS.DEFAULT_TIMEOUT_MS + 5_000;
      if (args.attachmentId !== undefined) {
        return downloadSmsAttachmentToLocal(args.attachmentId, options, timeoutMs);
      }
      const params = new URLSearchParams();
      if (typeof args.source === 'string') params.set('source', args.source);
      if (typeof args.category === 'string') params.set('category', args.category);
      if (typeof args.deviceId === 'string') params.set('deviceId', args.deviceId);
      if (typeof args.sender === 'string') params.set('sender', args.sender);
      if (typeof args.query === 'string') params.set('query', args.query);
      if (typeof args.sinceMs === 'number') params.set('sinceMs', String(Math.trunc(args.sinceMs)));
      if (typeof args.untilMs === 'number') params.set('untilMs', String(Math.trunc(args.untilMs)));
      if (typeof args.afterSeq === 'number') params.set('afterSeq', String(Math.trunc(args.afterSeq)));
      if (typeof args.limit === 'number') params.set('limit', String(Math.trunc(args.limit)));
      if (typeof args.syncLive === 'boolean') params.set('syncLive', args.syncLive ? '1' : '0');
      if (typeof args.timeoutMs === 'number') params.set('timeoutMs', String(Math.trunc(args.timeoutMs)));
      const qs = params.toString();
      const path = qs ? `${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}?${qs}` : MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES;
      return mobileAssistantHttpRequest('GET', path, undefined, options, timeoutMs);
    },

    [MOBILE_ASSISTANT_MCP_TOOLS.ACTION_TRIGGER]: async (input) => {
      const args = asRecord(input);
      switch (args.action) {
        case 'settings':
          return mobileAssistantHttpRequest('GET', MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS, undefined, options);
        case 'list': {
          const params = new URLSearchParams();
          if (typeof args.status === 'string') params.set('status', args.status);
          if (typeof args.deviceId === 'string') params.set('deviceId', args.deviceId);
          if (typeof args.limit === 'number') params.set('limit', String(Math.trunc(args.limit)));
          const qs = params.toString();
          const reqPath = qs ? `${MOBILE_ASSISTANT_ACTION_API_PATH.LIST}?${qs}` : MOBILE_ASSISTANT_ACTION_API_PATH.LIST;
          return mobileAssistantHttpRequest('GET', reqPath, undefined, options);
        }
        case 'cancel': {
          const actionId = normalizeMobileAssistantActionId(args.id);
          if (!actionId) {
            return { status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: 'invalid action id' };
          }
          return mobileAssistantHttpRequest('POST', MOBILE_ASSISTANT_ACTION_API_PATH.cancel(actionId), {}, options);
        }
        case 'trigger': {
          const body = {
            ...pickDefined(args, ['actionType', 'delivery', 'title', 'body', 'payload', 'deviceId', 'tag', 'ttlSeconds']),
            ...(caller.serverId ? { originServerId: caller.serverId } : {}),
            ...(caller.sessionName ? { originSessionName: caller.sessionName } : {}),
          };
          return mobileAssistantHttpRequest('POST', MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER, body, options);
        }
        default:
          return { status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message: 'invalid mobile action operation' };
      }
    },
  };

  return handlers;
}

function toolResult(result: ToolResult): CallToolResult {
  return {
    structuredContent: result,
    content: [{ type: 'text', text: JSON.stringify(result) }],
    isError: result.status === 'error',
  };
}

export function registerMobileAssistantMcpTools(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: MobileAssistantMcpToolDeps = {},
): ReadonlyMap<string, RegisteredTool> {
  const handlers = createMobileAssistantMcpToolHandlers(caller, deps);
  const registered = new Map<string, RegisteredTool>();
  for (const name of MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST) {
    registered.set(name, server.registerTool(name, {
      description: descriptions[name],
      inputSchema: schemas[name],
    }, async (args: unknown) => toolResult(await handlers[name](args))));
  }
  return registered;
}
