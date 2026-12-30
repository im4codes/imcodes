// Source-side client for the machine-exec relay (core of MCP tools 5.2). A FULL
// daemon calls these with ITS OWN serverId + token; the server resolves the
// target independently and enforces authz. Returns the end-to-end outcome union
// (never collapsed), so the agent tool can distinguish "did not run" (retry-safe)
// from "indeterminate" from a real command result.
//
// Trust-boundary rules (controlled-node-remote-exec, transport safety):
//   * The exec response is decoded by the SHARED strict decoder
//     (`decodeMachineExecHttpEnvelope`: protocol + version + outcome + reason +
//     unknown-key + cross-field). ANY ambiguity — fetch rejection, non-2xx body,
//     wrong protocol/version, illegal outcome/reason, forbidden/missing result
//     fields, oversized body — maps to `dispatched_no_result` (INDETERMINATE),
//     never `not_dispatched`, because the command MAY already have run.
//   * Bodies are read with the shared escaping-aware byte cap
//     (`MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES`) so a mis-routed/compromised
//     endpoint cannot make a FULL daemon buffer unbounded output.
//   * `listMachines` throws a typed `MachineControlPlaneError` (kind `unbound` /
//     `transport` / `http_status` / `malformed`) on any failure — only a valid,
//     bounded `{machines:[...]}` with canonical items is a real account list.
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import {
  canonicalMachineOs,
  decodeMachineExecHttpEnvelope,
  decodeMachineExecHttpStreamFrame,
  MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES,
  MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE,
  MACHINE_EXEC_HTTP_STREAM_MAX_BYTES,
  MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY,
  MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE,
  MACHINE_LIST_INCLUDE_EXTERNAL_MCP_QUERY,
  MACHINE_LIST_INCLUDE_EXTERNAL_MCP_VALUE,
  MACHINE_LIST_MAX_ITEMS_QUERY,
  resolveMachineListMaxItems,
  NODE_ROLE,
  REMOTE_EXEC_DEFAULT_TIMEOUT_MS,
  REMOTE_EXEC_MAX_TIMEOUT_MS,
  REMOTE_EXEC_MIN_TIMEOUT_MS,
  isMachineAccessRole,
  isValidMachineExternalMcpGroups,
  validateMachineExecListResultFrame,
  validateMachineExecStopResultFrame,
  type ExecWorkloadSummary,
  type RemoteExecOutcome,
  type RemoteExecOutputChunk,
  type RemoteExecShell,
  type MachineExecHttpEnvelope,
  type MachineExecHttpReason,
  type MachineExternalMcpGroupSummary,
  type MachineSummary,
  DAEMON_MACHINE_LIST_ITEM_KEYS,
} from '../../shared/remote-exec.js';
import {
  CONTROLLED_NODE_CAPABILITY_MAX_ITEMS,
  CONTROLLED_NODE_CAPABILITY_MAX_LENGTH,
} from '../../shared/controlled-node-capabilities.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { isValidMachineName } from '../../shared/machine-reference.js';
import { isControlledNodeId } from '../../shared/controlled-node-identity.js';
import {
  AUTHORITY_DENIAL_HEADER,
  PERMISSION_DENIED_REASON,
  SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
  TURN_AUTHORITY_TOKEN_PREFIX,
} from '../../shared/shared-machine-authority.js';
import { MACHINE_DENIAL_REASON } from '../../shared/machine-access-policy.js';
import { PORT_FORWARD_ERRORS } from '../../shared/port-forward.js';
import { FS_GENERIC_ERROR_CODES } from '../../shared/fs-error-codes.js';

export interface ExecRemoteOptions {
  serverUrl: string;
  sourceServerId: string;
  sourceToken: string;
  sharedMachineAuthority?: string;
  targetServerId: string;
  command: string;
  shell?: RemoteExecShell;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: (chunk: RemoteExecOutputChunk) => void | Promise<void>;
  fetchImpl?: typeof fetch;
}

export interface ExecRemoteResult {
  outcome: RemoteExecOutcome;
  reason?: MachineExecHttpReason;
  httpStatus?: number;
  authorityInvalidated?: boolean;
  diagnostic?: string;
  ok?: boolean;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  truncated?: boolean;
  durationMs?: number;
  error?: string;
}

export interface ControlPlaneHttpErrorDetails {
  status?: number;
  serverError?: string;
  serverReason?: string;
  authorityInvalidatedHeader?: boolean;
}

export type AuthorityDenialClassification =
  | 'confirmed_turn_invalidation'
  | 'possible_turn_invalidation'
  | 'none';

/** Machine control-plane call failed or returned an unusable response (distinct from "no machines"). */
export class MachineControlPlaneError extends Error {
  constructor(
    public readonly kind: 'unbound' | 'transport' | 'http_status' | 'malformed',
    message: string,
    public readonly details?: ControlPlaneHttpErrorDetails,
  ) {
    super(message);
    this.name = 'MachineControlPlaneError';
  }
}

const MAX_ERROR_BODY_BYTES = 16_384;
const SAFE_DIAGNOSTIC_TEXT_MAX_CHARS = 160;
export const MACHINE_HTTP_CLIENT_BUFFER_MS = 45_000;
export const MACHINE_HTTP_CLIENT_MAX_DEADLINE_MS = REMOTE_EXEC_MAX_TIMEOUT_MS + 60_000;

const NODE_HTTP_NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Convert a Node `IncomingMessage` to a standard Fetch `Response`, handling
 * every WHATWG null-body status (`101`, `204`, `205`, `304`) safely.
 */
export function adaptNodeHttpResponse(res: http.IncomingMessage): Response {
  const resHeaders = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (Array.isArray(value)) {
      for (const entry of value) resHeaders.append(key, entry);
    } else if (typeof value === 'string') {
      resHeaders.set(key, value);
    }
  }
  const status = res.statusCode ?? 500;
  const isNullBody = NODE_HTTP_NULL_BODY_STATUSES.has(status);
  if (isNullBody) {
    res.resume();
  }
  const webBody = isNullBody
    ? null
    : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
  return new Response(webBody, {
    status,
    statusText: res.statusMessage ?? '',
    headers: resHeaders,
  });
}

export type NodeHttpRequestFactory = (
  url: URL,
  options: http.RequestOptions,
) => http.ClientRequest;

/**
 * Default Node HTTP(S) POST helper used when callers do not inject `fetchImpl`.
 * Uses Node's built-in `http`/`https` modules (no runtime external dependency
 * such as `undici` needed in omit-dev installs) and avoids undici's default
 * 300s `headersTimeout` / `bodyTimeout` so `1800s–3600s` remote runs are
 * bounded solely by the explicit `AbortSignal`.
 */
export function postLongMachineJsonWithNodeHttp(
  url: string,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
  requestFactory?: NodeHttpRequestFactory,
): Promise<Response> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
  }
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | null = null;
    let responseStream: http.IncomingMessage | null = null;
    const cleanupAbort = () => {
      signal.removeEventListener('abort', onAbort);
    };
    const failOnce = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      if (responseStream && !responseStream.destroyed) responseStream.destroy();
      if (req && !req.destroyed) req.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onAbort = () => {
      const err = signal.reason instanceof Error ? signal.reason : new Error('aborted');
      req?.destroy(err);
      if (responseStream && !responseStream.destroyed) {
        responseStream.destroy(err);
      }
      if (!settled) {
        settled = true;
        cleanupAbort();
        reject(err);
      }
    };

    try {
      const parsed = new URL(url);
      const makeRequest: NodeHttpRequestFactory = requestFactory
        ?? ((target, opts) => (target.protocol === 'https:' ? https : http).request(target, opts));
      const bodyBuffer = Buffer.from(body, 'utf8');
      req = makeRequest(parsed, {
        method: 'POST',
        headers: {
          ...headers,
          'content-length': String(bodyBuffer.byteLength),
        },
      });
      // Ensure Node socket idle timer never cuts off quiet builds before our AbortSignal fires.
      req.setTimeout(0);
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('error', (err) => {
        failOnce(err);
      });
      req.on('response', (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        try {
          const response = adaptNodeHttpResponse(res);
          settled = true;
          responseStream = res;
          res.once('close', cleanupAbort);
          res.once('end', cleanupAbort);
          resolve(response);
        } catch (err) {
          responseStream = res;
          failOnce(err);
        }
      });
      req.end(bodyBuffer);
    } catch (err) {
      failOnce(err);
    }
  });
}

/**
 * Run an HTTP machine-relay request + body read under an explicit long deadline.
 */
export async function withLongMachineHttpDeadline<T>(
  deadlineMs: number,
  parentSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation timed out', 'TimeoutError'));
  }, deadlineMs);
  timer.unref?.();
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

const SAFE_CONTROL_PLANE_CODE_SET: ReadonlySet<string> = new Set([
  ...Object.values(MACHINE_DENIAL_REASON),
  ...Object.values(PORT_FORWARD_ERRORS),
  TURN_AUTHORITY_INVALIDATED_REASON,
  PERMISSION_DENIED_REASON,
  SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON,
  'daemon_token_route_not_allowed',
  'scoped_auth',
  'target_forbidden',
  'exec_disabled',
  'target_unavailable',
  'daemon_offline',
  'capability_unavailable',
  'rate_limited',
  FS_GENERIC_ERROR_CODES.INVALID_REQUEST,
  'forbidden',
  'unauthorized',
  'not_found',
  'direct_timeout',
  'direct_failed',
  'upload_failed',
  'upload_timeout',
  'download_failed',
  'download_timeout',
  'handle_expired',
  FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
  'request_id_conflict',
  FS_GENERIC_ERROR_CODES.INTERNAL_ERROR,
  'intent_unavailable',
  'relay_denied',
  'service_unavailable',
  'unavailable',
  FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE,
  'invalid_body',
  'request_too_large',
  'controlled_node_forbidden',
  'shared_participant_forbidden',
  'shared_machine_authority_invalid',
  'invalid_display_name',
  'invalid_remark',
  'desk_required',
  'desk_membership_required',
]);

const EXEC_DISABLED_HINT =
  "remote control/exec is disabled on target controlled node — waiting will not help; enable exec/remote control on that node's settings";
const SHARED_HOST_TURN_REQUIRED_HINT =
  'no active turn-authority grant on this turn (non-turn trigger or local auto-continue on shared host) — waiting or retrying inside this turn will not help; start a fresh normal user message/turn';
const PERMISSION_DENIED_HINT =
  'permission denied or access policy blocked — waiting will not help; verify machine ownership, share/execute grants, or host access settings';
const NODE_OFFLINE_HINT =
  'controlled node is temporarily offline or reconnecting — wait briefly and retry';
const RATE_LIMITED_HINT =
  'rate limited — wait briefly before retrying';
const CONTROL_PLANE_TRANSIENT_HINT =
  'temporary Server or network unavailability — wait briefly and retry';

const TURN_AUTHORITY_CONFIRMED_PRE_DISPATCH_HINT =
  'transient interruption — turn-authority grant is missing, expired, or invalidated (commonly caused by a Server restart or a newer turn superseding it), NOT a controlled-node outage or permanent permission block; retry once reconnected or in a new turn';
const TURN_AUTHORITY_CONFIRMED_POST_DISPATCH_HINT =
  'transient interruption — turn-authority grant is missing, expired, or invalidated (commonly caused by a Server restart or a newer turn superseding it), NOT a controlled-node outage or permanent permission block; if this action had already been dispatched or staged, verify remote state before repeating it';
const TURN_AUTHORITY_POSSIBLE_PRE_DISPATCH_HINT =
  'possible transient interruption — HTTP 403 / scoped authorization denial without a specific turn-invalidation code (may reflect an invalidated turn grant from a Server restart or a scoped credential/permission rule; do NOT assume controlled-node downtime — retry on a new turn or verify permissions)';
const TURN_AUTHORITY_POSSIBLE_POST_DISPATCH_HINT =
  'possible transient interruption — HTTP 403 / scoped authorization denial without a specific turn-invalidation code (may reflect an invalidated turn grant from a Server restart or a scoped credential/permission rule; do NOT assume controlled-node downtime — verify remote state before repeating and check permissions)';

/** Only emit strict allowlisted machine-readable discriminators; never echo arbitrary upstream prose or secrets. */
export function allowlistedControlPlaneCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (SAFE_CONTROL_PLANE_CODE_SET.has(trimmed)) return trimmed;
  if (/^http_\d{3}$/.test(trimmed)) return trimmed;
  return undefined;
}

/** Bound and strip tokens/secrets from local transport/exception messages before formatting errors. */
export function sanitizeDiagnosticText(value: unknown): string {
  if (typeof value !== 'string') return 'request_failed';
  const cleaned = value
    .replace(new RegExp(`(?:${TURN_AUTHORITY_TOKEN_PREFIX}|imta_)[A-Za-z0-9_-]+`, 'g'), '[redacted_token]')
    .replace(/\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2}\b/g, '[redacted_jwt]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, SAFE_DIAGNOSTIC_TEXT_MAX_CHARS)
    .trim();
  return cleaned || 'request_failed';
}

export function extractHttpErrorDetailsFromObject(
  value: unknown,
  status?: number,
  authorityInvalidatedHeader?: boolean,
): ControlPlaneHttpErrorDetails {
  const details: ControlPlaneHttpErrorDetails = {
    ...(status !== undefined ? { status } : {}),
    ...(authorityInvalidatedHeader ? { authorityInvalidatedHeader: true } : {}),
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return details;
  const record = value as Record<string, unknown>;
  const serverError = allowlistedControlPlaneCode(record.error);
  const serverReason = allowlistedControlPlaneCode(record.reason);
  if (serverError) details.serverError = serverError;
  if (serverReason) details.serverReason = serverReason;
  return details;
}

export async function parseControlPlaneHttpError(res: Response): Promise<ControlPlaneHttpErrorDetails> {
  const authorityInvalidatedHeader =
    res.headers?.get?.(AUTHORITY_DENIAL_HEADER)?.trim() === TURN_AUTHORITY_INVALIDATED_REASON;
  const text = await readBoundedText(res, MAX_ERROR_BODY_BYTES);
  if (!text) return { status: res.status, ...(authorityInvalidatedHeader ? { authorityInvalidatedHeader: true } : {}) };
  try {
    return extractHttpErrorDetailsFromObject(JSON.parse(text), res.status, authorityInvalidatedHeader);
  } catch {
    return { status: res.status, ...(authorityInvalidatedHeader ? { authorityInvalidatedHeader: true } : {}) };
  }
}

export function classifyAuthorityDetails(
  details?: ControlPlaneHttpErrorDetails,
  message?: string,
): AuthorityDenialClassification {
  if (details?.status !== undefined && details.status !== 403) {
    return 'none';
  }
  const isHttp403 = details?.status === 403 || (details?.status === undefined && Boolean(message && /\bhttp_403\b/.test(message)));
  if (!isHttp403) {
    return 'none';
  }
  const serverReason = details?.serverReason;
  const serverError = details?.serverError;
  if (
    details?.authorityInvalidatedHeader === true
    || serverReason === TURN_AUTHORITY_INVALIDATED_REASON
    || serverError === TURN_AUTHORITY_INVALIDATED_REASON
  ) {
    return 'confirmed_turn_invalidation';
  }
  const isSpecificPolicyCode = (code?: string): boolean => Boolean(
    code
    && code !== 'forbidden'
    && code !== 'scoped_auth'
    && code !== TURN_AUTHORITY_INVALIDATED_REASON,
  );
  if (isSpecificPolicyCode(serverReason) || isSpecificPolicyCode(serverError)) {
    return 'none';
  }
  if (serverReason === 'scoped_auth' || serverError === 'scoped_auth' || isHttp403) {
    return 'possible_turn_invalidation';
  }
  return 'none';
}

const GENERIC_CONTROL_PLANE_WRAPPER_CODES: ReadonlySet<string> = new Set([
  'forbidden',
  'unauthorized',
  'target_forbidden',
  'scoped_auth',
  FS_GENERIC_ERROR_CODES.INTERNAL_ERROR,
]);

/**
 * Select the most specific allowlisted diagnostic code(s) from structured `{ reason, error }`
 * fields so generic wrappers like `target_forbidden` or `forbidden` never hide a specific policy
 * discriminator such as `private_device_blocked_for_host` or `permission_denied`.
 */
export function formatAllowlistedDiagnosticCode(details?: ControlPlaneHttpErrorDetails): string | undefined {
  const reason = details?.serverReason;
  const error = details?.serverError;
  if (!reason && !error) return undefined;
  if (!reason) return error;
  if (!error || reason === error) return reason;
  const reasonIsGeneric = GENERIC_CONTROL_PLANE_WRAPPER_CODES.has(reason);
  const errorIsGeneric = GENERIC_CONTROL_PLANE_WRAPPER_CODES.has(error);
  if (!errorIsGeneric && reasonIsGeneric) return error;
  if (!reasonIsGeneric && errorIsGeneric) return reason;
  if (!errorIsGeneric && !reasonIsGeneric) return `${reason}: ${error}`;
  return reason;
}

export function classifyAuthorityDenial(err: MachineControlPlaneError): AuthorityDenialClassification {
  return classifyAuthorityDetails(err.details, err.message);
}

/**
 * Build a safe, bounded post-dispatch diagnostic for non-envelope HTTP 403 responses
 * (for example legacy Servers or proxies rejecting before emitting a structured envelope),
 * preserving `dispatched_no_result` uncertainty while surfacing turn-invalidation vs policy codes.
 */
export function buildNonEnvelopeHttpDiagnostic(
  res: Pick<Response, 'status' | 'headers'>,
  parsedJson: unknown,
): string | undefined {
  if (res.status < 400) return undefined;
  const headerInvalidated = res.headers?.get?.(AUTHORITY_DENIAL_HEADER)?.trim() === TURN_AUTHORITY_INVALIDATED_REASON;
  const details = extractHttpErrorDetailsFromObject(parsedJson, res.status, headerInvalidated);
  const code = formatAllowlistedDiagnosticCode(details);
  const prefix = code ? `HTTP ${res.status} (${code})` : `HTTP ${res.status}`;
  if (res.status === 403) {
    const classification = classifyAuthorityDetails(details);
    if (classification !== 'none') {
      return formatTurnAuthorityInvalidationMessage(prefix, { classification, postDispatch: true });
    }
    const guided = formatRemoteControlGuidanceMessage(prefix, {
      reason: details.serverReason,
      error: details.serverError,
      status: res.status,
      postDispatch: true,
    });
    return `${guided}; dispatch outcome is indeterminate — verify remote state before repeating`;
  }
  if (res.status === 429) {
    return `${prefix} (${RATE_LIMITED_HINT}; dispatch outcome is indeterminate — verify remote state before repeating)`;
  }
  if (res.status >= 500) {
    return `${prefix} (${CONTROL_PLANE_TRANSIENT_HINT}; dispatch outcome is indeterminate — verify remote state before repeating)`;
  }
  if (res.status === 401) {
    return `${prefix} (${PERMISSION_DENIED_HINT}; dispatch outcome is indeterminate — verify remote state before repeating)`;
  }
  return undefined;
}

export const buildNonEnvelopeHttp403Diagnostic = buildNonEnvelopeHttpDiagnostic;

export function buildTransportDiagnostic(err: unknown): string {
  const detail = sanitizeDiagnosticText((err as Error | undefined)?.message);
  return `${formatRemoteControlGuidanceMessage(`transport error: ${detail}`, { kind: 'transport', postDispatch: true })}; dispatch outcome is indeterminate — verify remote state before repeating`;
}

const SPECIFIC_NODE_OFFLINE_CODES = new Set<string>([
  'daemon_offline',
  'node_offline',
  'exec_offline',
]);

const OFFLINE_CODES = new Set<string>([
  'target_unavailable',
  ...SPECIFIC_NODE_OFFLINE_CODES,
]);

const PERMISSION_CODES = new Set<string>([
  'target_forbidden',
  PERMISSION_DENIED_REASON,
  'not_authorized_for_server',
  MACHINE_DENIAL_REASON.NO_ACCESS,
  MACHINE_DENIAL_REASON.EXECUTE_NOT_GRANTED,
  MACHINE_DENIAL_REASON.PRIVATE_DEVICE_BLOCKED_FOR_HOST,
  'relay_denied',
  'daemon_token_route_not_allowed',
  'forbidden',
  'unauthorized',
]);

const TRANSIENT_CODES = new Set<string>([
  'intent_unavailable',
  FS_GENERIC_ERROR_CODES.INTERNAL_ERROR,
  'service_unavailable',
  'unavailable',
  'direct_timeout',
  'direct_failed',
  'upload_timeout',
  'upload_failed',
  'download_timeout',
  'download_failed',
  'p2p_failed',
  'timeout',
]);

export function formatRemoteControlGuidanceMessage(
  prefix: string,
  options: {
    reason?: string;
    error?: string;
    status?: number;
    kind?: 'unbound' | 'transport' | 'http_status' | 'malformed';
    classification?: AuthorityDenialClassification;
    postDispatch?: boolean;
  } = {},
): string {
  if (
    prefix.includes('turn-authority grant is missing')
    || prefix.includes('possible transient interruption')
    || prefix.includes('waiting will not help')
    || prefix.includes('waiting or retrying inside this turn will not help')
    || prefix.includes('wait briefly and retry')
    || prefix.includes('wait briefly before retrying')
  ) {
    return prefix;
  }
  const classification = options.classification ?? 'none';
  if (classification !== 'none') {
    return formatTurnAuthorityInvalidationMessage(prefix, {
      classification,
      postDispatch: options.postDispatch,
    });
  }
  const codes = [options.reason, options.error].filter((v): v is string => typeof v === 'string' && v.length > 0);
  if (options.status === 429 || codes.includes('rate_limited')) {
    return `${prefix} (${RATE_LIMITED_HINT})`;
  }
  if (codes.includes(SHARED_HOST_DAEMON_AUTHORITY_REQUIRED_REASON)) {
    return `${prefix} (${SHARED_HOST_TURN_REQUIRED_HINT})`;
  }
  if (codes.includes(MACHINE_DENIAL_REASON.EXEC_DISABLED) || codes.includes('exec_disabled')) {
    return `${prefix} (${EXEC_DISABLED_HINT})`;
  }
  if (codes.some((code) => SPECIFIC_NODE_OFFLINE_CODES.has(code))) {
    return `${prefix} (${NODE_OFFLINE_HINT})`;
  }
  if (options.status !== undefined && options.status >= 500) {
    return `${prefix} (${CONTROL_PLANE_TRANSIENT_HINT})`;
  }
  if (codes.some((code) => OFFLINE_CODES.has(code))) {
    return `${prefix} (${NODE_OFFLINE_HINT})`;
  }
  if (codes.some((code) => PERMISSION_CODES.has(code)) || options.status === 401 || options.status === 403) {
    return `${prefix} (${PERMISSION_DENIED_HINT})`;
  }
  if (options.kind === 'transport' || codes.some((code) => TRANSIENT_CODES.has(code))) {
    return `${prefix} (${CONTROL_PLANE_TRANSIENT_HINT})`;
  }
  return prefix;
}

export function isTurnAuthorityInvalidationError(err: MachineControlPlaneError): boolean {
  return classifyAuthorityDenial(err) !== 'none';
}

export function formatTurnAuthorityInvalidationMessage(
  prefix: string,
  options: { classification?: AuthorityDenialClassification; postDispatch?: boolean } = {},
): string {
  const classification = options.classification ?? 'confirmed_turn_invalidation';
  if (classification === 'none') return prefix;
  if (prefix.includes('turn-authority grant is missing') || prefix.includes('possible transient interruption')) {
    return prefix;
  }
  const hint = classification === 'confirmed_turn_invalidation'
    ? (options.postDispatch ? TURN_AUTHORITY_CONFIRMED_POST_DISPATCH_HINT : TURN_AUTHORITY_CONFIRMED_PRE_DISPATCH_HINT)
    : (options.postDispatch ? TURN_AUTHORITY_POSSIBLE_POST_DISPATCH_HINT : TURN_AUTHORITY_POSSIBLE_PRE_DISPATCH_HINT);
  return `${prefix} (${hint})`;
}

/** List responses are small JSON; bounded independently of the exec output envelope and scaled with maxItems. */
export const MAX_LIST_RESPONSE_BYTES = 1_000_000;

/** Scale the list response byte cap proportionally when IMCODES_MACHINE_LIST_MAX_ITEMS exceeds the default. */
export function resolveMachineListMaxResponseBytes(maxItems = resolveMachineListMaxItems()): number {
  return Math.max(MAX_LIST_RESPONSE_BYTES, maxItems * 4_096);
}

export function authHeaders(sourceServerId: string, sourceToken: string, sharedMachineAuthority?: string): Record<string, string> {
  return {
    'X-Server-Id': sourceServerId,
    authorization: `Bearer ${sourceToken}`,
    ...(sharedMachineAuthority ? { [SHARED_MACHINE_AUTHORITY_HEADER]: sharedMachineAuthority } : {}),
  };
}

/**
 * Read a response body as UTF-8 with a hard byte cap. Prefers streaming so an
 * over-cap body is cancelled without full buffering; falls back to text/json for
 * injected mocks. Returns null on over-cap or any read error.
 */
export async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  const anyRes = res as unknown as {
    body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> };
    text?: () => Promise<string>;
    json?: () => Promise<unknown>;
  };
  const reader = anyRes.body?.getReader?.();
  if (reader) {
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) { await reader.cancel().catch(() => {}); return null; }
          chunks.push(Buffer.from(value));
        }
      }
    } catch { return null; }
    return Buffer.concat(chunks).toString('utf8');
  }
  try {
    if (typeof anyRes.text === 'function') {
      const t = await anyRes.text();
      return Buffer.byteLength(t, 'utf8') > maxBytes ? null : t;
    }
    if (typeof anyRes.json === 'function') {
      const t = JSON.stringify(await anyRes.json());
      return Buffer.byteLength(t, 'utf8') > maxBytes ? null : t;
    }
  } catch { return null; }
  return null;
}

function resultFromEnvelope(e: MachineExecHttpEnvelope, httpStatus?: number): ExecRemoteResult {
  return {
    outcome: e.outcome,
    reason: e.reason,
    ...(httpStatus !== undefined && e.outcome === 'not_dispatched' ? { httpStatus } : {}),
    ...(e.ok !== undefined ? { ok: e.ok } : {}),
    ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
    ...(e.stdout !== undefined ? { stdout: e.stdout } : {}),
    ...(e.stderr !== undefined ? { stderr: e.stderr } : {}),
    ...(e.timedOut !== undefined ? { timedOut: e.timedOut } : {}),
    ...(e.truncated !== undefined ? { truncated: e.truncated } : {}),
    ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
    ...(e.error !== undefined ? { error: e.error } : {}),
  };
}

/** Consume the negotiated NDJSON stream without buffering the long-running response. */
async function readExecStream(
  res: Response,
  onOutput?: (chunk: RemoteExecOutputChunk) => void | Promise<void>,
): Promise<ExecRemoteResult | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let pending = '';
  let totalBytes = 0;
  let nextSeq = 0;
  let terminal: MachineExecHttpEnvelope | null = null;
  let invalid = false;

  const processLine = async (line: string): Promise<void> => {
    if (invalid || !line) return;
    if (Buffer.byteLength(line, 'utf8') > MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES + 128 * 1024) {
      invalid = true;
      return;
    }
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { invalid = true; return; }
    const decoded = decodeMachineExecHttpStreamFrame(raw);
    if (!decoded.ok) { invalid = true; return; }
    if (decoded.value.kind === 'chunk') {
      if (terminal || decoded.value.seq !== nextSeq) { invalid = true; return; }
      nextSeq++;
      try {
        await onOutput?.({ seq: decoded.value.seq, stream: decoded.value.stream, chunk: decoded.value.chunk });
      } catch {
        // Progress notification delivery is best-effort; the terminal result is authoritative.
      }
      return;
    }
    if (terminal) { invalid = true; return; }
    terminal = decoded.value.result;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MACHINE_EXEC_HTTP_STREAM_MAX_BYTES) {
        invalid = true;
        await reader.cancel().catch(() => {});
        break;
      }
      pending += decoder.decode(value, { stream: true });
      for (;;) {
        const newline = pending.indexOf('\n');
        if (newline < 0) break;
        const line = pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
        await processLine(line);
      }
    }
    pending += decoder.decode();
    if (pending.trim()) await processLine(pending.replace(/\r$/, ''));
  } catch {
    return null;
  }
  return invalid || !terminal ? null : resultFromEnvelope(terminal, res.status);
}

/** Run a one-shot command on a controlled target via the relay. Never throws; ambiguity → indeterminate. */
export async function execRemote(opts: ExecRemoteOptions): Promise<ExecRemoteResult> {
  const base = opts.serverUrl.replace(/\/+$/, '');
  const url = `${base}/api/machine/exec?serverId=${encodeURIComponent(opts.targetServerId)}`;
  const effectiveTimeoutMs = Math.min(
    Math.max(opts.timeoutMs ?? REMOTE_EXEC_DEFAULT_TIMEOUT_MS, REMOTE_EXEC_MIN_TIMEOUT_MS),
    REMOTE_EXEC_MAX_TIMEOUT_MS,
  );
  const clientDeadlineMs = Math.min(effectiveTimeoutMs + MACHINE_HTTP_CLIENT_BUFFER_MS, MACHINE_HTTP_CLIENT_MAX_DEADLINE_MS);
  const headers: Record<string, string> = {
    ...authHeaders(opts.sourceServerId, opts.sourceToken, opts.sharedMachineAuthority),
    'content-type': 'application/json',
    ...(opts.onOutput ? { accept: MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE } : {}),
  };
  const body = JSON.stringify({
    command: opts.command,
    ...(opts.shell ? { shell: opts.shell } : {}),
    ...(typeof opts.timeoutMs === 'number' ? { timeoutMs: opts.timeoutMs } : {}),
  });

  return await withLongMachineHttpDeadline(clientDeadlineMs, opts.signal, async (signal) => {
    let res: Response;
    try {
      res = opts.fetchImpl
        ? await opts.fetchImpl(url, { method: 'POST', headers, body, signal })
        : await postLongMachineJsonWithNodeHttp(url, headers, body, signal);
    } catch (err) {
      // Transport failed AFTER the request may have been sent → indeterminate.
      return { outcome: 'dispatched_no_result', diagnostic: buildTransportDiagnostic(err) };
    }
    const indeterminateFromHttp = (parsedBody?: unknown): ExecRemoteResult => {
      const diagnostic = buildNonEnvelopeHttpDiagnostic(res, parsedBody);
      return diagnostic
        ? { outcome: 'dispatched_no_result', diagnostic }
        : { outcome: 'dispatched_no_result' };
    };
    const contentType = res.headers?.get?.('content-type')?.toLowerCase() ?? '';
    if (contentType.includes(MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE)) {
      return await readExecStream(res, opts.onOutput) ?? indeterminateFromHttp();
    }
    const text = await readBoundedText(res, MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES);
    if (text === null) return indeterminateFromHttp();
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return indeterminateFromHttp(); }
    const decoded = decodeMachineExecHttpEnvelope(parsed);
    if (!decoded.ok) return indeterminateFromHttp(parsed);
    const result = resultFromEnvelope(decoded.value, res.status);
    if (
      result.outcome === 'not_dispatched'
      && res.status === 403
      && res.headers?.get?.(AUTHORITY_DENIAL_HEADER)?.trim() === TURN_AUTHORITY_INVALIDATED_REASON
    ) {
      result.authorityInvalidated = true;
    }
    return result;
  });
}

export type MachineListItem = MachineSummary & {
  nodeId: string;
  refName: string;
  displayName: string;
  execEnabled: boolean;
  teamIds?: string[];
  teamNames?: string[];
  externalMcpGroups?: MachineExternalMcpGroupSummary[];
};

/** Strict per-item validation: known keys only, controlled role, canonical OS (or absent). */
function isValidMachineListItem(v: unknown): v is MachineListItem {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const m = v as Record<string, unknown>;
  for (const key in m) if (!DAEMON_MACHINE_LIST_ITEM_KEYS.has(key)) return false;
  if (typeof m.serverId !== 'string' || m.serverId.length === 0
    || !isControlledNodeId(m.nodeId)
    || typeof m.name !== 'string' || m.name.length === 0
    || typeof m.refName !== 'string' || (m.refName.length > 0 && !isValidMachineName(m.refName))
    || typeof m.displayName !== 'string') return false;
  if (typeof m.online !== 'boolean' || typeof m.execEnabled !== 'boolean') return false;
  if (m.nodeRole !== NODE_ROLE.CONTROLLED) return false;
  if (m.accessRole !== undefined && !isMachineAccessRole(m.accessRole)) return false;
  if (m.os !== undefined && canonicalMachineOs(m.os) === undefined) return false;
  if (m.lastSeenMs !== undefined && (typeof m.lastSeenMs !== 'number' || !Number.isFinite(m.lastSeenMs))) return false;
  // Display-only fields a newer Server may add. They never reach the agent-facing
  // tool result, but rejecting them would break this node against that Server.
  if (m.daemonVersion !== undefined && typeof m.daemonVersion !== 'string') return false;
  if (m.updateAvailable !== undefined && typeof m.updateAvailable !== 'boolean') return false;
  if (m.autoUnlockConfigured !== undefined && typeof m.autoUnlockConfigured !== 'boolean') return false;
  // Which daemon owns this machine's desktop. Emitted once a controlled node has
  // a canonical host; omitting it here rejected the WHOLE list and took the
  // control plane down with `malformed`. Presentation only, like the fields
  // above: access is re-resolved server-side on every request.
  if (m.hostServerId !== undefined && (typeof m.hostServerId !== 'string' || m.hostServerId.length === 0)) return false;
  // Which groups the machine is in. Presentation only; access is always
  // resolved server-side per request, never from anything this node was told.
  const groupList = (value: unknown): boolean =>
    value === undefined || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));
  if (!groupList(m.teamIds) || !groupList(m.teamNames)) return false;
  // Forward-compatible: accept bounded string arrays so a newer Server
  // advertising a future capability token never fails list validation.
  if (
    m.capabilities !== undefined
    && (!Array.isArray(m.capabilities)
      || m.capabilities.length > CONTROLLED_NODE_CAPABILITY_MAX_ITEMS
      || !m.capabilities.every(
        (entry) => typeof entry === 'string' && entry.length <= CONTROLLED_NODE_CAPABILITY_MAX_LENGTH,
      ))
  ) {
    return false;
  }
  if (m.externalMcpGroups !== undefined && !isValidMachineExternalMcpGroups(m.externalMcpGroups)) {
    return false;
  }
  return true;
}

/**
 * List the account's controllable machines with DB-backed presence. Throws a
 * `MachineControlPlaneError` on any non-2xx / malformed / over-limit response;
 * only a valid, bounded `{machines:[...]}` is a real (possibly empty) list.
 */
export async function listMachines(opts: {
  serverUrl: string; sourceServerId: string; sourceToken: string; sharedMachineAuthority?: string; includeOffline?: boolean; signal?: AbortSignal; fetchImpl?: typeof fetch;
}): Promise<MachineListItem[]> {
  if (opts.signal?.aborted) {
    throw new MachineControlPlaneError('transport', 'machines API request aborted');
  }
  const maxItems = resolveMachineListMaxItems();
  const doFetch = opts.fetchImpl ?? fetch;
  const base = opts.serverUrl.replace(/\/+$/, '');
  let res: Response;
  try {
    res = await doFetch(
      `${base}/api/machines?serverId=${encodeURIComponent(opts.sourceServerId)}&${MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY}=${MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE}&${MACHINE_LIST_INCLUDE_EXTERNAL_MCP_QUERY}=${MACHINE_LIST_INCLUDE_EXTERNAL_MCP_VALUE}&${MACHINE_LIST_MAX_ITEMS_QUERY}=${maxItems}`,
      {
      headers: authHeaders(opts.sourceServerId, opts.sourceToken, opts.sharedMachineAuthority),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    if (opts.signal?.aborted) {
      throw new MachineControlPlaneError('transport', 'machines API request aborted');
    }
    throw new MachineControlPlaneError(
      'transport',
      formatRemoteControlGuidanceMessage(
        `machines API unreachable: ${sanitizeDiagnosticText((err as Error).message)}`,
        { kind: 'transport' },
      ),
    );
  }
  if (!res.ok) {
    const details = await parseControlPlaneHttpError(res);
    const rawLabel = formatAllowlistedDiagnosticCode(details);
    const reasonLabel = rawLabel && rawLabel !== 'forbidden' ? rawLabel : undefined;
    const baseMessage = `machines API returned http_${res.status}${reasonLabel ? ` (${reasonLabel})` : ''}`;
    const err = new MachineControlPlaneError('http_status', baseMessage, details);
    const classification = classifyAuthorityDenial(err);
    throw new MachineControlPlaneError(
      'http_status',
      formatRemoteControlGuidanceMessage(baseMessage, {
        reason: details.serverReason,
        error: details.serverError,
        status: res.status,
        classification,
      }),
      details,
    );
  }
  const text = await readBoundedText(res, resolveMachineListMaxResponseBytes(maxItems));
  if (text === null) throw new MachineControlPlaneError('malformed', 'machines API response exceeded byte cap or was unreadable');
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new MachineControlPlaneError('malformed', 'machines API response was not valid JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || Object.keys(data as Record<string, unknown>).some((key) => key !== 'machines')) {
    throw new MachineControlPlaneError('malformed', 'machines API response had an invalid envelope');
  }
  const machines = (data as { machines?: unknown }).machines;
  if (!Array.isArray(machines)) throw new MachineControlPlaneError('malformed', 'machines API response had no machines array');
  if (machines.length > maxItems) throw new MachineControlPlaneError('malformed', `machines API returned more than ${maxItems} items`);
  if (!machines.every(isValidMachineListItem)) throw new MachineControlPlaneError('malformed', 'machines API returned an item failing strict validation');
  const items = machines as MachineListItem[];
  // Access-scoped list already excludes unauthorized targets. Keep online
  // read-only/group-shared machines visible even when execEnabled=false; the
  // action-specific daemon gate and relay admission enforce execute grants.
  return opts.includeOffline ? items : items.filter((m) => m.online);
}

export interface ExecRemoteControlOptions {
  serverUrl: string;
  sourceServerId: string;
  sourceToken: string;
  sharedMachineAuthority?: string;
  targetServerId: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export type ExecRemoteListResponse =
  | {
      ok: true;
      workloads: ExecWorkloadSummary[];
      liveScopeCount?: number;
      maxLiveScopes?: number;
      sliceMemoryBytes?: number;
      hostTotalRamBytes?: number;
      hostAvailableRamBytes?: number;
    }
  | {
      ok: false;
      reason: MachineExecHttpReason | 'rate_limited';
      httpStatus?: number;
      authorityInvalidated?: boolean;
      error: string;
    };

export type ExecRemoteStopResponse =
  | { ok: true; stopped: string[]; notFound: string[] }
  | {
      ok: false;
      reason: MachineExecHttpReason | 'rate_limited';
      httpStatus?: number;
      authorityInvalidated?: boolean;
      error: string;
    };

const EXEC_CONTROL_TIMEOUT_MS = 20_000;

async function postExecControl(
  opts: ExecRemoteControlOptions,
  subpath: 'list' | 'stop',
  body: Record<string, unknown>,
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; reason: MachineExecHttpReason | 'rate_limited'; httpStatus?: number; authorityInvalidated?: boolean; error: string }
> {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = opts.serverUrl.replace(/\/+$/, '');
  const endpoint = subpath === 'list' ? '/api/machine/exec/list' : '/api/machine/exec/stop';
  const url = `${base}${endpoint}?serverId=${encodeURIComponent(opts.targetServerId)}`;
  const ac = new AbortController();
  const onCallerAbort = () => ac.abort();
  opts.signal?.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => ac.abort(new Error('exec_control_timeout')), EXEC_CONTROL_TIMEOUT_MS);
  timer.unref?.();
  try {
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: {
          ...authHeaders(opts.sourceServerId, opts.sourceToken, opts.sharedMachineAuthority),
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
    } catch (err) {
      return {
        ok: false,
        reason: 'relay_deadline',
        error: formatRemoteControlGuidanceMessage(
          `machine exec/${subpath} unreachable: ${sanitizeDiagnosticText((err as Error | undefined)?.message)}`,
          { kind: 'transport' },
        ),
      };
    }

    const authorityInvalidated =
      res.status === 403
      && res.headers?.get?.(AUTHORITY_DENIAL_HEADER)?.trim() === TURN_AUTHORITY_INVALIDATED_REASON;
    const text = await readBoundedText(res, MAX_LIST_RESPONSE_BYTES);
    let parsed: Record<string, unknown> | null = null;
    if (text) {
      try {
        const raw = JSON.parse(text) as unknown;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }
    if (!res.ok || parsed?.ok !== true) {
      const serverReason = typeof parsed?.reason === 'string' ? parsed.reason : undefined;
      const serverError = typeof parsed?.error === 'string' ? sanitizeDiagnosticText(parsed.error) : undefined;
      const reason: MachineExecHttpReason | 'rate_limited' = res.status === 429
        ? 'rate_limited'
        : (serverReason as MachineExecHttpReason | undefined)
          ?? (res.status === 401 || res.status === 403 ? 'scoped_auth' : res.status === 400 ? 'invalid_request' : 'target_unavailable');
      const baseMsg = serverError ?? `exec/${subpath} returned http_${res.status}`;
      const details = extractHttpErrorDetailsFromObject(parsed, res.status, authorityInvalidated);
      const classification = classifyAuthorityDetails(details, baseMsg);
      const message = classification !== 'none'
        ? formatTurnAuthorityInvalidationMessage(baseMsg, { classification })
        : formatRemoteControlGuidanceMessage(baseMsg, {
            reason: details.serverReason ?? reason,
            error: details.serverError,
            status: res.status,
          });
      return {
        ok: false,
        reason,
        httpStatus: res.status,
        ...(authorityInvalidated ? { authorityInvalidated: true } : {}),
        error: message,
      };
    }
    return { ok: true, data: parsed };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onCallerAbort);
  }
}

export async function execRemoteList(opts: ExecRemoteControlOptions): Promise<ExecRemoteListResponse> {
  const res = await postExecControl(opts, 'list', {});
  if (!res.ok) return res;
  const validated = validateMachineExecListResultFrame({
    type: DAEMON_MSG.MACHINE_EXEC_LIST_RESULT,
    correlationId: 'http-control',
    ...res.data,
  });
  if (!validated.ok || !validated.value.ok) {
    return {
      ok: false,
      reason: 'invalid_result',
      error: validated.ok ? (validated.value.error ?? 'list_failed') : `malformed_exec_list:${validated.error}`,
    };
  }
  const { workloads, liveScopeCount, maxLiveScopes, sliceMemoryBytes, hostTotalRamBytes, hostAvailableRamBytes } = validated.value;
  return {
    ok: true,
    workloads,
    ...(liveScopeCount !== undefined ? { liveScopeCount } : {}),
    ...(maxLiveScopes !== undefined ? { maxLiveScopes } : {}),
    ...(sliceMemoryBytes !== undefined ? { sliceMemoryBytes } : {}),
    ...(hostTotalRamBytes !== undefined ? { hostTotalRamBytes } : {}),
    ...(hostAvailableRamBytes !== undefined ? { hostAvailableRamBytes } : {}),
  };
}

export async function execRemoteStop(
  opts: ExecRemoteControlOptions & { workload?: string; all?: boolean },
): Promise<ExecRemoteStopResponse> {
  const body: Record<string, unknown> = {
    ...(opts.workload !== undefined ? { workload: opts.workload } : {}),
    ...(opts.all !== undefined ? { all: opts.all } : {}),
  };
  const res = await postExecControl(opts, 'stop', body);
  if (!res.ok) return res;
  const validated = validateMachineExecStopResultFrame({
    type: DAEMON_MSG.MACHINE_EXEC_STOP_RESULT,
    correlationId: 'http-control',
    ...res.data,
  });
  if (!validated.ok || !validated.value.ok) {
    return {
      ok: false,
      reason: 'invalid_result',
      error: validated.ok ? (validated.value.error ?? 'stop_failed') : `malformed_exec_stop:${validated.error}`,
    };
  }
  return { ok: true, stopped: validated.value.stopped, notFound: validated.value.notFound };
}
