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
import {
  canonicalMachineOs,
  decodeMachineExecHttpEnvelope,
  decodeMachineExecHttpStreamFrame,
  MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES,
  MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE,
  MACHINE_EXEC_HTTP_STREAM_MAX_BYTES,
  MACHINE_LIST_MAX_ITEMS,
  NODE_ROLE,
  isMachineAccessRole,
  type RemoteExecOutcome,
  type RemoteExecOutputChunk,
  type RemoteExecShell,
  type MachineExecHttpEnvelope,
  type MachineExecHttpReason,
  type MachineSummary,
  DAEMON_MACHINE_LIST_ITEM_KEYS,
} from '../../shared/remote-exec.js';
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
  'invalid_request',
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
  'sensitive_path_forbidden',
  'request_id_conflict',
  'internal_error',
  'relay_denied',
  'file_too_large',
  'invalid_body',
  'request_too_large',
]);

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
    .replace(new RegExp(`${TURN_AUTHORITY_TOKEN_PREFIX}[A-Za-z0-9_-]+`, 'g'), '[redacted_token]')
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
  if (serverReason === 'scoped_auth' || serverError === 'scoped_auth') {
    return 'possible_turn_invalidation';
  }
  if (details?.status === 403 || (message ? /\bhttp_403\b/.test(message) : false)) {
    return 'possible_turn_invalidation';
  }
  return 'none';
}

const GENERIC_CONTROL_PLANE_WRAPPER_CODES: ReadonlySet<string> = new Set([
  'forbidden',
  'unauthorized',
  'target_forbidden',
  'scoped_auth',
  'internal_error',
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
export function buildNonEnvelopeHttp403Diagnostic(
  res: Pick<Response, 'status' | 'headers'>,
  parsedJson: unknown,
): string | undefined {
  if (res.status !== 403) return undefined;
  const headerInvalidated = res.headers?.get?.(AUTHORITY_DENIAL_HEADER)?.trim() === TURN_AUTHORITY_INVALIDATED_REASON;
  const details = extractHttpErrorDetailsFromObject(parsedJson, 403, headerInvalidated);
  const classification = classifyAuthorityDetails(details);
  const code = formatAllowlistedDiagnosticCode(details);
  const prefix = code ? `HTTP 403 (${code})` : 'HTTP 403';
  if (classification !== 'none') {
    return formatTurnAuthorityInvalidationMessage(prefix, { classification, postDispatch: true });
  }
  return `${prefix}; dispatch outcome is indeterminate — verify remote state before repeating`;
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

/** List responses are small JSON; bound independently of the exec output envelope. */
const MAX_LIST_RESPONSE_BYTES = 1_000_000;

function authHeaders(sourceServerId: string, sourceToken: string, sharedMachineAuthority?: string): Record<string, string> {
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

function resultFromEnvelope(e: MachineExecHttpEnvelope): ExecRemoteResult {
  return {
    outcome: e.outcome,
    reason: e.reason,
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
  return invalid || !terminal ? null : resultFromEnvelope(terminal);
}

/** Run a one-shot command on a controlled target via the relay. Never throws; ambiguity → indeterminate. */
export async function execRemote(opts: ExecRemoteOptions): Promise<ExecRemoteResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = opts.serverUrl.replace(/\/+$/, '');
  const url = `${base}/api/machine/exec?serverId=${encodeURIComponent(opts.targetServerId)}`;
  let res: Response;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: {
        ...authHeaders(opts.sourceServerId, opts.sourceToken, opts.sharedMachineAuthority),
        'content-type': 'application/json',
        ...(opts.onOutput ? { accept: MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE } : {}),
      },
      body: JSON.stringify({
        command: opts.command,
        ...(opts.shell ? { shell: opts.shell } : {}),
        ...(typeof opts.timeoutMs === 'number' ? { timeoutMs: opts.timeoutMs } : {}),
      }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch {
    // Transport failed AFTER the request may have been sent → indeterminate.
    return { outcome: 'dispatched_no_result' };
  }
  const indeterminateFrom403 = (parsedBody?: unknown): ExecRemoteResult => {
    const diagnostic = buildNonEnvelopeHttp403Diagnostic(res, parsedBody);
    return diagnostic
      ? { outcome: 'dispatched_no_result', diagnostic }
      : { outcome: 'dispatched_no_result' };
  };
  const contentType = res.headers?.get?.('content-type')?.toLowerCase() ?? '';
  if (contentType.includes(MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE)) {
    return await readExecStream(res, opts.onOutput) ?? indeterminateFrom403();
  }
  const text = await readBoundedText(res, MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES);
  if (text === null) return indeterminateFrom403();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return indeterminateFrom403(); }
  const decoded = decodeMachineExecHttpEnvelope(parsed);
  if (!decoded.ok) return indeterminateFrom403(parsed);
  const result = resultFromEnvelope(decoded.value);
  if (
    result.outcome === 'not_dispatched'
    && res.headers?.get?.(AUTHORITY_DENIAL_HEADER)?.trim() === TURN_AUTHORITY_INVALIDATED_REASON
  ) {
    result.authorityInvalidated = true;
  }
  return result;
}

export type MachineListItem = MachineSummary & { nodeId: string; refName: string; displayName: string; execEnabled: boolean };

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
  return true;
}

/**
 * List the account's controllable machines with DB-backed presence. Throws a
 * `MachineControlPlaneError` on any non-2xx / malformed / over-limit response;
 * only a valid, bounded `{machines:[...]}` is a real (possibly empty) list.
 */
export async function listMachines(opts: {
  serverUrl: string; sourceServerId: string; sourceToken: string; sharedMachineAuthority?: string; includeOffline?: boolean; fetchImpl?: typeof fetch;
}): Promise<MachineListItem[]> {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = opts.serverUrl.replace(/\/+$/, '');
  let res: Response;
  try {
    res = await doFetch(`${base}/api/machines?serverId=${encodeURIComponent(opts.sourceServerId)}`, {
      headers: authHeaders(opts.sourceServerId, opts.sourceToken, opts.sharedMachineAuthority),
    });
  } catch (err) {
    throw new MachineControlPlaneError('transport', `machines API unreachable: ${(err as Error).message}`);
  }
  if (!res.ok) {
    const details = await parseControlPlaneHttpError(res);
    const rawLabel = formatAllowlistedDiagnosticCode(details);
    const reasonLabel = rawLabel && rawLabel !== 'forbidden' ? rawLabel : undefined;
    const baseMessage = `machines API returned http_${res.status}${reasonLabel ? ` (${reasonLabel})` : ''}`;
    const err = new MachineControlPlaneError('http_status', baseMessage, details);
    const classification = classifyAuthorityDenial(err);
    if (classification !== 'none') {
      throw new MachineControlPlaneError(
        'http_status',
        formatTurnAuthorityInvalidationMessage(baseMessage, { classification }),
        details,
      );
    }
    throw err;
  }
  const text = await readBoundedText(res, MAX_LIST_RESPONSE_BYTES);
  if (text === null) throw new MachineControlPlaneError('malformed', 'machines API response exceeded byte cap or was unreadable');
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new MachineControlPlaneError('malformed', 'machines API response was not valid JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || Object.keys(data as Record<string, unknown>).some((key) => key !== 'machines')) {
    throw new MachineControlPlaneError('malformed', 'machines API response had an invalid envelope');
  }
  const machines = (data as { machines?: unknown }).machines;
  if (!Array.isArray(machines)) throw new MachineControlPlaneError('malformed', 'machines API response had no machines array');
  if (machines.length > MACHINE_LIST_MAX_ITEMS) throw new MachineControlPlaneError('malformed', `machines API returned more than ${MACHINE_LIST_MAX_ITEMS} items`);
  if (!machines.every(isValidMachineListItem)) throw new MachineControlPlaneError('malformed', 'machines API returned an item failing strict validation');
  const items = machines as MachineListItem[];
  // Access-scoped list already excludes unauthorized targets. Keep online
  // read-only/group-shared machines visible even when execEnabled=false; the
  // action-specific daemon gate and relay admission enforce execute grants.
  return opts.includeOffline ? items : items.filter((m) => m.online);
}
