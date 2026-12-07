import {
  COMPUTER_USE_HTTP_RESPONSE_MAX_BYTES,
  COMPUTER_USE_MIN_TIMEOUT_MS,
  computerUseDefaultTimeoutMs,
  computerUseMaxTimeoutMs,
  decodeComputerUseHttpEnvelope,
  type ComputerUseHttpReason,
  type ComputerUseOutcome,
  type ComputerUseResult,
  type ComputerUseToolName,
} from '../../shared/computer-use.js';
import type { SessionResourceOwnerIdentity } from '../../shared/session-resource-lifecycle.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../shared/shared-machine-authority.js';
import {
  buildNonEnvelopeHttpDiagnostic,
  buildTransportDiagnostic,
  MACHINE_HTTP_CLIENT_BUFFER_MS,
  MACHINE_HTTP_CLIENT_MAX_DEADLINE_MS,
  postLongMachineJsonWithNodeHttp,
  withLongMachineHttpDeadline,
} from './machine-exec-client.js';

export interface ComputerUseRemoteOptions {
  serverUrl: string;
  sourceServerId: string;
  sourceToken: string;
  sharedMachineAuthority?: string;
  targetServerId: string;
  tool: ComputerUseToolName;
  arguments?: Record<string, unknown>;
  timeoutMs?: number;
  resourceOwner?: SessionResourceOwnerIdentity;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface ComputerUseRemoteResult {
  outcome: ComputerUseOutcome;
  result?: ComputerUseResult;
  reason?: ComputerUseHttpReason;
  httpStatus?: number;
  authorityInvalidated?: boolean;
  diagnostic?: string;
  error?: string;
}

function authHeaders(sourceServerId: string, sourceToken: string, sharedMachineAuthority?: string): Record<string, string> {
  return {
    'X-Server-Id': sourceServerId,
    authorization: `Bearer ${sourceToken}`,
    ...(sharedMachineAuthority ? { [SHARED_MACHINE_AUTHORITY_HEADER]: sharedMachineAuthority } : {}),
  };
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  const reader = res.body?.getReader?.();
  if (reader) {
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) { await reader.cancel().catch(() => {}); return null; }
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks).toString('utf8');
    } catch { return null; }
  }
  try {
    const text = await res.text();
    return Buffer.byteLength(text, 'utf8') > maxBytes ? null : text;
  } catch { return null; }
}

export async function computerUseCall(opts: ComputerUseRemoteOptions): Promise<ComputerUseRemoteResult> {
  const base = opts.serverUrl.replace(/\/+$/, '');
  const url = `${base}/api/machine/computer-use?serverId=${encodeURIComponent(opts.targetServerId)}`;
  const effectiveTimeoutMs = Math.min(
    Math.max(opts.timeoutMs ?? computerUseDefaultTimeoutMs(opts.tool), COMPUTER_USE_MIN_TIMEOUT_MS),
    computerUseMaxTimeoutMs(opts.tool),
  );
  const clientDeadlineMs = Math.min(effectiveTimeoutMs + MACHINE_HTTP_CLIENT_BUFFER_MS, MACHINE_HTTP_CLIENT_MAX_DEADLINE_MS);
  const headers: Record<string, string> = {
    ...authHeaders(opts.sourceServerId, opts.sourceToken, opts.sharedMachineAuthority),
    'content-type': 'application/json',
  };
  const body = JSON.stringify({
    tool: opts.tool,
    ...(opts.arguments ? { arguments: opts.arguments } : {}),
    ...(typeof opts.timeoutMs === 'number' ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.resourceOwner ? { resourceOwner: opts.resourceOwner } : {}),
  });

  return await withLongMachineHttpDeadline(clientDeadlineMs, opts.signal, async (signal) => {
    let res: Response;
    try {
      res = opts.fetchImpl
        ? await opts.fetchImpl(url, { method: 'POST', headers, body, signal })
        : await postLongMachineJsonWithNodeHttp(url, headers, body, signal);
    } catch (err) {
      return { outcome: 'dispatched_no_result', diagnostic: buildTransportDiagnostic(err) };
    }
    const indeterminateFromHttp = (parsedBody?: unknown): ComputerUseRemoteResult => {
      const diagnostic = buildNonEnvelopeHttpDiagnostic(res, parsedBody);
      return diagnostic
        ? { outcome: 'dispatched_no_result', diagnostic }
        : { outcome: 'dispatched_no_result' };
    };
    const text = await readBoundedText(res, COMPUTER_USE_HTTP_RESPONSE_MAX_BYTES);
    if (text === null) return indeterminateFromHttp();
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return indeterminateFromHttp(); }
    const decoded = decodeComputerUseHttpEnvelope(parsed);
    if (!decoded.ok) return indeterminateFromHttp(parsed);
    const outcome = decoded.value.outcome;
    const httpStatus = outcome === 'not_dispatched' && typeof res.status === 'number' ? res.status : undefined;
    const authorityInvalidated =
      outcome === 'not_dispatched'
      && res.status === 403
      && res.headers?.get?.(AUTHORITY_DENIAL_HEADER)?.trim() === TURN_AUTHORITY_INVALIDATED_REASON;
    return {
      outcome,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(decoded.value.result ? { result: decoded.value.result } : {}),
      ...(decoded.value.reason ? { reason: decoded.value.reason } : {}),
      ...(authorityInvalidated ? { authorityInvalidated: true } : {}),
    };
  });
}
