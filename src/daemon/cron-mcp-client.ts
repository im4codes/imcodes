import {
  CRON_COMPLETION_POLICY,
  CRON_MANAGED_TARGET_ONLY_CAPABILITY_V1,
  type CronAction,
  type CronCommandAction,
  type CronCompletionPolicy,
  type CronScriptPreCheck,
  type CronSendAction,
} from '../../shared/cron-types.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import { buildMemoryMcpSourceProvenance, type MemoryMcpSourceProvenance } from '../../shared/memory-mcp-provenance.js';
import type { MCPFeatureFlagValues } from '../../shared/memory-mcp-feature-flags.js';
import { validateMcpCronAction } from './cron-action-validator.js';
import { DEVICE_TIMEZONE_HEADER } from '../../shared/http-header-names.js';
import { normalizeClientTimezone } from '../../shared/client-timezone.js';
import { DAEMON_TOKEN_ROUTE_NOT_ALLOWED, daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import {
  isSharedMachineAuthorityInvalidationResponse,
  resolveDaemonServerAuthHeaders,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';
import {
  CRON_RESTRICTED_ACTOR_EXTERNAL_CLI,
  CRON_RESTRICTED_ACTOR_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
} from '../../shared/shared-machine-authority.js';
import type { CronAuthorityResolution } from './shared-machine-authority.js';
import {
  formatNetworkErrorMessage,
  isPreConnectNetworkError,
  withPreConnectRetry,
  type PreConnectRetryOptions,
} from '../util/pre-connect-retry.js';

const CRON_EXPIRES_AT_MAX_MS = 90 * 24 * 60 * 60 * 1000;
const CRON_LIST_LIMIT_MAX = 100;
const DEFAULT_TIMEOUT_MS = 15_000;
const CRON_RETRY_MAX_ATTEMPTS = 3;
const CRON_RETRY_BASE_DELAY_MS = 500;
const CRON_RETRY_MAX_DELAY_MS = 2_000;
const TRANSIENT_GET_SOCKET_CODES: ReadonlySet<string> = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE']);
const TRANSIENT_GET_SOCKET_MESSAGES = /other side closed|socket hang up|ECONNRESET/i;
const TRANSIENT_GET_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

export interface CronServerEndpoint {
  serverId: string;
  workerUrl: string;
  /** The daemon's server token: the cron API refuses a request that does not present it. */
  token: string;
}

export interface CronMcpClientOptions {
  endpoint?: CronServerEndpoint | null;
  fetchImpl?: typeof fetch;
  featureFlags?: MCPFeatureFlagValues;
  nowMs?: () => number;
  runtimeServerId?: string | null;
  timeoutMs?: number;
  deviceTimezone?: string | null;
  /** Optional retry policy override for transient network failures (test seam). */
  preConnectRetry?: PreConnectRetryOptions;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  loadCronAuthority?: () => Promise<CronAuthorityResolution>;
}

export interface CronCreateInput extends MemoryMcpSourceProvenance {
  name: string;
  cronExpr: string;
  shortIntervalReason?: string;
  projectName: string;
  targetRole?: string;
  targetSessionName?: string | null;
  action: unknown;
  timezone?: string;
  expiresAt?: number | null;
  completionPolicy?: CronCompletionPolicy;
  userId?: string;
  serverId?: string;
  token?: string;
  actorId?: string;
}

export interface CronCreateSelfInput {
  name: string;
  cronExpr: string;
  shortIntervalReason?: string;
  projectName: string;
  targetRole: string;
  targetSessionName?: string | null;
  message: string;
  timezone?: string;
  expiresAt?: number | null;
  completionPolicy?: CronCompletionPolicy;
  onlyWhenIdle?: boolean;
  preCheck?: CronScriptPreCheck;
}

export interface CronUpdateSelfInput {
  id: string;
  name?: string;
  cronExpr?: string;
  shortIntervalReason?: string;
  projectName: string;
  message?: string;
  timezone?: string;
  expiresAt?: number | null;
  completionPolicy?: CronCompletionPolicy;
  onlyWhenIdle?: boolean;
  preCheck?: CronScriptPreCheck | null;
  force?: boolean;
}

export interface CronUpdateInput extends MemoryMcpSourceProvenance {
  id: string;
  name?: string;
  cronExpr?: string;
  shortIntervalReason?: string;
  projectName?: string;
  /** Caller project asserted against the locked DB row on MCP updates. */
  expectedProjectName?: string;
  targetRole?: string;
  targetSessionName?: string | null;
  action?: unknown;
  timezone?: string;
  expiresAt?: number | null;
  completionPolicy?: CronCompletionPolicy;
  force?: boolean;
  userId?: string;
  serverId?: string;
  token?: string;
  actorId?: string;
}

export interface CronListInput {
  projectName?: string | null;
  limit?: number;
  userId?: string;
  serverId?: string;
  token?: string;
  actorId?: string;
}
export type CronStatus = 'active' | 'paused';

export type CronMcpFailure =
  { status: 'error'; reason: MCPErrorReason; message: string };

export type CronMcpResult<T> = ({ status: 'ok' } & T) | CronMcpFailure;

async function loadBoundEndpoint(): Promise<CronServerEndpoint | null> {
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    const creds = await loadCredentials();
    if (!creds?.serverId || !creds.workerUrl || !creds.token) return null;
    return {
      serverId: creds.serverId,
      workerUrl: creds.workerUrl,
      token: creds.token,
    };
  } catch {
    return null;
  }
}

function error(reason: MCPErrorReason, message: string): CronMcpFailure {
  return { status: 'error', reason, message: sanitizeErrorMessage(message) };
}

function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/token[=:]\s*[^&\s]+/gi, 'token=[redacted]')
    .replace(/https?:\/\/[^\s)]+/gi, '[redacted-url]')
    .replace(/\s+at\s+.*$/gms, '')
    .slice(0, 300);
}

function cleanBaseUrl(workerUrl: string): string {
  return workerUrl.replace(/\/+$/, '');
}

function cleanRuntimeServerId(serverId: string | null | undefined): string | null {
  return typeof serverId === 'string' && serverId.trim() ? serverId.trim() : null;
}

function cronUrl(
  endpoint: CronServerEndpoint,
  runtimeServerId: string,
  suffix: string,
  method: DaemonHttpMethod,
  restrictedExternalCli = false,
  managedCommandWrite = false,
): string {
  // Keep literal path segments here so the static daemon-route inventory guard resolves each mount exactly.
  const encodedId = encodeURIComponent(runtimeServerId);
  const path = managedCommandWrite
    ? (restrictedExternalCli
      ? `/api/server/${encodedId}/cron-restricted-managed${suffix}`
      : `/api/server/${encodedId}/cron-managed${suffix}`)
    : (restrictedExternalCli
      ? `/api/server/${encodedId}/cron-restricted${suffix}`
      : `/api/server/${encodedId}/cron${suffix}`);
  return daemonApiUrl(cleanBaseUrl(endpoint.workerUrl), method, path);
}

async function getEndpoint(
  options: CronMcpClientOptions,
): Promise<{ endpoint: CronServerEndpoint; runtimeServerId: string } | CronMcpFailure> {
  const endpoint = options.endpoint !== undefined ? options.endpoint : await loadBoundEndpoint();
  if (!endpoint?.serverId || !endpoint.workerUrl || !endpoint.token) {
    return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'Cron MCP requires a bound daemon server credential');
  }
  const runtimeServerId = cleanRuntimeServerId(options.runtimeServerId) ?? cleanRuntimeServerId(endpoint.serverId);
  if (!runtimeServerId) return error(MCP_ERROR_REASONS.IDENTITY_REJECTED, 'Cron MCP requires local server identity');
  return { endpoint, runtimeServerId };
}

function validateExpiresAt(expiresAt: number | null | undefined, nowMs: number): CronMcpFailure | null {
  if (expiresAt === undefined || expiresAt === null) return null;
  if (!Number.isFinite(expiresAt)) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'expiresAt must be a finite timestamp');
  if (expiresAt > nowMs + CRON_EXPIRES_AT_MAX_MS) {
    return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'expiresAt must be no more than 90 days from now');
  }
  return null;
}

function clampListLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return CRON_LIST_LIMIT_MAX;
  return Math.min(Math.max(1, Math.trunc(limit)), CRON_LIST_LIMIT_MAX);
}

async function parseJsonResponse(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function responseMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    if (
      (record.error === 'cron_short_interval_reason_required' || record.error === 'cron_interval_too_short')
      && typeof record.message === 'string'
      && record.message.trim()
    ) {
      return record.message;
    }
    if (typeof record.error === 'string') {
      const reason = typeof record.reason === 'string' && record.reason.trim() ? record.reason.trim() : '';
      return reason && reason !== record.error ? `${record.error} (${reason})` : record.error;
    }
    if (typeof record.message === 'string') return record.message;
  }
  return fallback;
}

class TransientCronHttpError extends Error {
  constructor(readonly result: CronMcpFailure) {
    super(result.message);
  }
}

function isIdempotentGetTransientError(err: unknown): boolean {
  if (err instanceof TransientCronHttpError) return true;
  if (isPreConnectNetworkError(err)) return true;
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && TRANSIENT_GET_SOCKET_CODES.has(code)) return true;
    if (TRANSIENT_GET_SOCKET_MESSAGES.test(current.message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

async function requestCron(
  endpoint: CronServerEndpoint,
  runtimeServerId: string,
  pathSuffix: string,
  init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> },
  options: CronMcpClientOptions,
  managedCommandWrite = false,
): Promise<CronMcpResult<{ body: unknown }>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const method = ((init.method ?? 'GET').toUpperCase()) as DaemonHttpMethod;
  const deviceTimezone = normalizeClientTimezone(
    options.deviceTimezone !== undefined
      ? options.deviceTimezone
      : Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  let initialAuthority: string | null = null;
  let useRestrictedRoute = false;
  try {
    const cronAuthority = await options.loadCronAuthority?.();
    if (cronAuthority) {
      initialAuthority = cronAuthority.authority ?? null;
      useRestrictedRoute = cronAuthority.restrictedExternalCli === true && !initialAuthority;
    } else {
      const headers = await resolveDaemonServerAuthHeaders(endpoint, {
        loadSharedMachineAuthority: options.loadSharedMachineAuthority,
      });
      initialAuthority = headers[SHARED_MACHINE_AUTHORITY_HEADER] ?? null;
    }
  } catch {
    return error(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, 'shared machine authority unavailable');
  }
  const url = cronUrl(endpoint, runtimeServerId, pathSuffix, method, useRestrictedRoute, managedCommandWrite);
  const runCronFetch = async (authority: string | null) => {
    const headers = await resolveDaemonServerAuthHeaders(
      { ...endpoint, sharedMachineAuthority: authority },
      {
        extraHeaders: {
          'Content-Type': 'application/json',
          ...(deviceTimezone ? { [DEVICE_TIMEZONE_HEADER]: deviceTimezone } : {}),
          ...(useRestrictedRoute ? { [CRON_RESTRICTED_ACTOR_HEADER]: CRON_RESTRICTED_ACTOR_EXTERNAL_CLI } : {}),
          ...init.headers,
        },
      },
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref?.();
    try {
      const res = await fetchImpl(url, {
        ...init,
        headers,
        signal: controller.signal,
      });
      const body = await parseJsonResponse(res);
      return { res, body };
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    return await withPreConnectRetry(async () => {
      const outcome = await withSharedMachineAuthorityRetry(
        {
          initialAuthority,
          refreshSharedMachineAuthority: useRestrictedRoute ? undefined : options.refreshSharedMachineAuthority,
          loadSharedMachineAuthority: useRestrictedRoute ? undefined : options.loadSharedMachineAuthority,
        },
        async (authority) => {
          const { res, body } = await runCronFetch(authority);
          if (res.status === 401) {
            return {
              result: error(MCP_ERROR_REASONS.IDENTITY_REJECTED, "The server rejected this daemon's credential for the cron API (HTTP 401); re-bind the daemon (imcodes bind) or update the server") as CronMcpResult<{ body: unknown }>,
              authorityInvalidated: false,
            };
          }
          if (!res.ok) {
            const record = body && typeof body === 'object' ? body as Record<string, unknown> : null;
            const isLegacyManagedRouteRejection = managedCommandWrite && (
              (res.status === 404 && record?.error !== 'not_found')
              || (res.status === 403 && record?.error === DAEMON_TOKEN_ROUTE_NOT_ALLOWED)
            );
            if (isLegacyManagedRouteRejection) {
              return {
                result: error(
                  MCP_ERROR_REASONS.FEATURE_DISABLED,
                  `Server upgrade required: project-scoped and managed command cron writes require ${CRON_MANAGED_TARGET_ONLY_CAPABILITY_V1}`,
                ) as CronMcpResult<{ body: unknown }>,
                authorityInvalidated: false,
              };
            }
            const failureReason = res.status === 403
              ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
              : MCP_ERROR_REASONS.INTERNAL_ERROR;
            const failure = error(failureReason, responseMessage(body, `Cron request failed with status ${res.status}`));
            if (method === 'GET' && TRANSIENT_GET_STATUSES.has(res.status)) {
              throw new TransientCronHttpError(failure);
            }
            return {
              result: failure as CronMcpResult<{ body: unknown }>,
              authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(res, body),
            };
          }
          return {
            result: { status: 'ok', body } as CronMcpResult<{ body: unknown }>,
            authorityInvalidated: false,
          };
        },
      );
      return outcome;
    }, {
      maxAttempts: CRON_RETRY_MAX_ATTEMPTS,
      baseDelayMs: CRON_RETRY_BASE_DELAY_MS,
      maxDelayMs: CRON_RETRY_MAX_DELAY_MS,
      shouldRetry: method === 'GET' ? isIdempotentGetTransientError : isPreConnectNetworkError,
      ...options.preConnectRetry,
    });
  } catch (err) {
    if (err instanceof TransientCronHttpError) return err.result;
    return error(MCP_ERROR_REASONS.INTERNAL_ERROR, formatNetworkErrorMessage(err));
  }
}

function buildCreateBody(
  input: Pick<CronCreateInput, 'name' | 'cronExpr' | 'shortIntervalReason' | 'projectName' | 'targetRole' | 'targetSessionName' | 'timezone' | 'expiresAt' | 'completionPolicy'>,
  runtimeServerId: string,
  action: CronAction,
): Record<string, unknown> {
  return {
    name: input.name,
    cronExpr: input.cronExpr,
    ...(input.shortIntervalReason !== undefined ? { shortIntervalReason: input.shortIntervalReason } : {}),
    serverId: runtimeServerId,
    projectName: input.projectName,
    targetRole: input.targetRole ?? 'brain',
    ...(input.targetSessionName !== undefined ? { targetSessionName: input.targetSessionName } : {}),
    action,
    ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    completionPolicy: input.completionPolicy ?? CRON_COMPLETION_POLICY.RECURRING,
  };
}

export async function cronMcpCreateSelf(
  input: CronCreateSelfInput,
  options: CronMcpClientOptions = {},
): Promise<CronMcpResult<{ body: unknown }>> {
  if (!input.message.trim()) {
    return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'message is required');
  }
  const expiresError = validateExpiresAt(input.expiresAt, (options.nowMs ?? Date.now)());
  if (expiresError) return expiresError;
  const identity = await getEndpoint(options);
  if ('status' in identity) return identity;
  return requestCron(identity.endpoint, identity.runtimeServerId, '', {
    method: 'POST',
    body: JSON.stringify(buildCreateBody(input, identity.runtimeServerId, {
      type: 'command',
      command: input.message,
      selfManaged: true,
      ...(input.onlyWhenIdle !== undefined ? { onlyWhenIdle: input.onlyWhenIdle } : {}),
      ...(input.preCheck ? { preCheck: input.preCheck } : {}),
    })),
  }, options);
}

function buildUpdateBody(input: CronUpdateInput, action: CronAction | undefined): Record<string, unknown> {
  return {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.cronExpr !== undefined ? { cronExpr: input.cronExpr } : {}),
    ...(input.shortIntervalReason !== undefined ? { shortIntervalReason: input.shortIntervalReason } : {}),
    ...(input.projectName !== undefined ? { projectName: input.projectName } : {}),
    ...(input.expectedProjectName !== undefined ? { expectedProjectName: input.expectedProjectName } : {}),
    ...(input.targetRole !== undefined ? { targetRole: input.targetRole } : {}),
    ...(input.targetSessionName !== undefined ? { targetSessionName: input.targetSessionName } : {}),
    ...(action !== undefined ? { action } : {}),
    ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.completionPolicy !== undefined ? { completionPolicy: input.completionPolicy } : {}),
  };
}

export async function cronMcpUpdateSelf(
  input: CronUpdateSelfInput,
  options: CronMcpClientOptions = {},
): Promise<CronMcpResult<{ body: unknown }>> {
  if (input.message !== undefined && !input.message.trim()) {
    return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'message must not be empty');
  }
  const expiresError = validateExpiresAt(input.expiresAt, (options.nowMs ?? Date.now)());
  if (expiresError) return expiresError;
  const identity = await getEndpoint(options);
  if ('status' in identity) return identity;
  const action: CronAction | undefined = input.message === undefined ? undefined : {
    type: 'command',
    command: input.message,
    selfManaged: true,
    ...(input.onlyWhenIdle !== undefined ? { onlyWhenIdle: input.onlyWhenIdle } : {}),
    ...(input.preCheck ? { preCheck: input.preCheck } : {}),
  };
  const suffix = `/${encodeURIComponent(input.id)}${input.force ? '?force=true' : ''}`;
  return requestCron(identity.endpoint, identity.runtimeServerId, suffix, {
    method: 'PUT',
    body: JSON.stringify(buildUpdateBody(input, action)),
  }, options);
}

function requiresManagedCommandWriteRoute(action: CronAction | undefined): boolean {
  return action?.type === 'command' && action.managedTargetOnly === true;
}

export async function cronMcpCreate(
  input: CronCreateInput,
  options: CronMcpClientOptions = {},
): Promise<CronMcpResult<{ body: unknown }>> {
  const actionResult = validateMcpCronAction(input.action, buildMemoryMcpSourceProvenance({
    sourceSessionName: input.sourceSessionName,
    sourceProjectName: input.sourceProjectName,
    sourceServerId: input.sourceServerId,
  }));
  if (!actionResult.ok) return error(actionResult.reason, actionResult.message);
  const expiresError = validateExpiresAt(input.expiresAt, (options.nowMs ?? Date.now)());
  if (expiresError) return expiresError;
  const identity = await getEndpoint(options);
  if ('status' in identity) return identity;
  return requestCron(identity.endpoint, identity.runtimeServerId, '', {
    method: 'POST',
    body: JSON.stringify(buildCreateBody(input, identity.runtimeServerId, actionResult.action)),
  }, options, requiresManagedCommandWriteRoute(actionResult.action));
}

export async function cronMcpUpdate(
  input: CronUpdateInput,
  options: CronMcpClientOptions = {},
): Promise<CronMcpResult<{ body: unknown }>> {
  let action: CronSendAction | CronCommandAction | undefined;
  if (input.action !== undefined) {
    const actionResult = validateMcpCronAction(input.action, buildMemoryMcpSourceProvenance({
      sourceSessionName: input.sourceSessionName,
      sourceProjectName: input.sourceProjectName,
      sourceServerId: input.sourceServerId,
    }));
    if (!actionResult.ok) return error(actionResult.reason, actionResult.message);
    action = actionResult.action;
  }
  const expiresError = validateExpiresAt(input.expiresAt, (options.nowMs ?? Date.now)());
  if (expiresError) return expiresError;
  const identity = await getEndpoint(options);
  if ('status' in identity) return identity;
  const suffix = `/${encodeURIComponent(input.id)}${input.force ? '?force=true' : ''}`;
  const useManagedRoute = requiresManagedCommandWriteRoute(action)
    || (typeof input.expectedProjectName === 'string' && input.expectedProjectName.length > 0);
  return requestCron(identity.endpoint, identity.runtimeServerId, suffix, {
    method: 'PUT',
    body: JSON.stringify(buildUpdateBody(input, action)),
  }, options, useManagedRoute);
}

export async function cronMcpDelete(
  id: string,
  options: CronMcpClientOptions = {},
  force = false,
): Promise<CronMcpResult<{ body: unknown }>> {
  const identity = await getEndpoint(options);
  if ('status' in identity) return identity;
  const suffix = `/${encodeURIComponent(id)}${force ? '?force=true' : ''}`;
  return requestCron(identity.endpoint, identity.runtimeServerId, suffix, { method: 'DELETE' }, options);
}

export async function cronMcpList(
  input: CronListInput = {},
  options: CronMcpClientOptions = {},
): Promise<CronMcpResult<{ body: unknown; limit: number }>> {
  const identity = await getEndpoint(options);
  if ('status' in identity) return identity;
  const limit = clampListLimit(input.limit);
  const params = new URLSearchParams({ limit: String(limit) });
  if (input.projectName) params.set('projectName', input.projectName);
  const result = await requestCron(identity.endpoint, identity.runtimeServerId, `?${params.toString()}`, { method: 'GET' }, options);
  if (result.status !== 'ok') return result;
  return { status: 'ok', body: result.body, limit };
}

export async function cronMcpSetStatus(
  id: string,
  status: CronStatus,
  options: CronMcpClientOptions = {},
): Promise<CronMcpResult<{ body: unknown }>> {
  if (!id.trim()) return error(MCP_ERROR_REASONS.VALIDATION_FAILED, 'id is required');
  const identity = await getEndpoint(options);
  if ('status' in identity) return identity;
  return requestCron(identity.endpoint, identity.runtimeServerId, `/${encodeURIComponent(id)}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  }, options);
}

export const cronMcpPause = (id: string, options?: CronMcpClientOptions) => cronMcpSetStatus(id, 'paused', options);
export const cronMcpResume = (id: string, options?: CronMcpClientOptions) => cronMcpSetStatus(id, 'active', options);
