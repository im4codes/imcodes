import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HOOK_SESSION_CREDENTIAL_ENV, hookCredentialHeaders } from '../../shared/hook-session-credential.js';
import { IMCODES_DAEMON_SESSION_NAME_ENV } from '../../shared/memory-mcp-env.js';
import { IMCODES_SESSION_ENV } from '../../shared/imcodes-send.js';
import { SESSION_RESOURCE_OWNER_ENV } from '../../shared/session-resource-lifecycle.js';
import { daemonServerAuthHeaders, type DaemonServerAuthCredentials } from '../../shared/daemon-server-auth.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_ACTOR_KIND,
  type SharedMachineAuthorityActorKind,
  SHARED_MACHINE_AUTHORITY_CRON_PURPOSE,
  SHARED_MACHINE_AUTHORITY_EXTERNAL_CLI_ACTOR_KIND,
  SHARED_MACHINE_AUTHORITY_HOOK_PATH,
  SHARED_MACHINE_AUTHORITY_REFRESH_HOOK_PATH,
  SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR,
  TURN_AUTHORITY_INVALIDATED_REASON,
  isSharedMachineAuthorityInvalidationReason,
} from '../../shared/shared-machine-authority.js';
import type { SessionRecord } from '../store/session-store.js';
import { getSession, loadStore } from '../store/session-store.js';
import {
  SESSION_DB_FILE,
  SESSION_DB_LEGACY_IMPORT_DONE,
  SESSION_DB_META_LEGACY_IMPORT,
  closeSessionDb,
  openSessionDbReadOnly,
  readSessionDbMeta,
  readSessionStoreSnapshot,
} from '../store/session-store-db.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import { HookAuthorityUnavailableError, resolveHookAuthority } from './hook-port.js';
import type { SessionResourceOwner } from './session-resource-registry.js';
import { sessionResourceOwnerFromEnv } from './session-resource-service.js';

export class HookRateLimitError extends Error {
  readonly name = 'HookRateLimitError';
  readonly statusCode = 429;
  readonly retryAfterMs?: number;
  readonly retryAt?: number;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
    this.retryAt = retryAfterMs === undefined ? undefined : Date.now() + retryAfterMs;
  }
}

export class DaemonSharedMachineAuthorityError extends Error {
  readonly name = 'DaemonSharedMachineAuthorityError';
  readonly code = 'shared_machine_authority_unavailable';
}

export async function resolveDaemonSharedMachineAuthority(
  loadSharedMachineAuthority?: () => Promise<string | null>,
): Promise<string | null> {
  try {
    return await loadSharedMachineAuthority?.() ?? null;
  } catch (cause) {
    throw new DaemonSharedMachineAuthorityError('shared machine authority unavailable', { cause });
  }
}

export async function resolveDaemonServerAuthHeaders(
  credentials: DaemonServerAuthCredentials,
  options: {
    loadSharedMachineAuthority?: () => Promise<string | null>;
    extraHeaders?: Record<string, string>;
  } = {},
): Promise<Record<string, string>> {
  const sharedMachineAuthority = credentials.sharedMachineAuthority === undefined
    ? await resolveDaemonSharedMachineAuthority(options.loadSharedMachineAuthority)
    : credentials.sharedMachineAuthority;
  return daemonServerAuthHeaders({ ...credentials, sharedMachineAuthority }, options.extraHeaders);
}

export const SHARED_MACHINE_AUTHORITY_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_TRANSIENT_HOOK_RETRY_DELAYS_MS: readonly number[] = [250, 500];

const TRANSIENT_HOOK_ERROR_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'EPIPE']);

function attachResponseStatus(err: unknown, statusCode: number | undefined): unknown {
  if (
    statusCode !== undefined
    && err instanceof Error
    && typeof (err as { statusCode?: unknown }).statusCode !== 'number'
  ) {
    (err as Error & { statusCode?: number }).statusCode = statusCode;
  }
  return err;
}

function isTransientHookTransportError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof HookRateLimitError) return false;
  if (typeof (err as { statusCode?: unknown }).statusCode === 'number') return false;
  if (err.message.startsWith('hook request timed out after ')) return true;
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' && TRANSIENT_HOOK_ERROR_CODES.has(code);
}

function postHookSendOnce(
  port: number,
  body: Record<string, unknown>,
  hookPath = '/send',
  senderSessionName?: string,
  timeoutMs?: number,
  acceptStructuredError = false,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown>> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    let settled = false;
    let responseStatusCode: number | undefined;
    let wallClockTimer: ReturnType<typeof setTimeout> | undefined;

    const settleResolve = (value: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      if (wallClockTimer !== undefined) clearTimeout(wallClockTimer);
      resolve(value);
    };
    const settleReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      if (wallClockTimer !== undefined) clearTimeout(wallClockTimer);
      reject(attachResponseStatus(err, responseStatusCode));
    };

    const req = http.request({
      agent: false,
      hostname: '127.0.0.1',
      port,
      path: hookPath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...(senderSessionName ? { 'x-imcodes-session': senderSessionName, ...hookCredentialHeaders(env) } : {}),
      },
    }, (res) => {
      responseStatusCode = res.statusCode ?? 500;
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('error', (err) => settleReject(err));
      res.on('aborted', () => {
        settleReject(new Error(`hook response aborted (status ${responseStatusCode ?? 0})`));
      });
      res.on('close', () => {
        if (!res.complete) {
          settleReject(new Error(`hook response closed incomplete (status ${responseStatusCode ?? 0})`));
        }
      });
      res.on('end', () => {
        try {
          const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : {};
          const statusCode = responseStatusCode ?? 500;
          const retryAfterHeader = res.headers['retry-after'];
          const retryAfterSeconds = typeof retryAfterHeader === 'string'
            ? Number(retryAfterHeader)
            : Number(Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : NaN);
          const retryAfterMs = statusCode === 429 && Number.isFinite(retryAfterSeconds)
            ? Math.max(0, Math.ceil(retryAfterSeconds * 1000))
            : typeof parsed.retryAfterMs === 'number' ? parsed.retryAfterMs : undefined;
          if (retryAfterMs !== undefined) parsed.retryAfterMs = retryAfterMs;
          if ((statusCode >= 400 || parsed.ok === false) && (!acceptStructuredError || statusCode === 404)) {
            if (statusCode === 429) {
              const error = new HookRateLimitError(
                typeof parsed.error === 'string' ? parsed.error : 'rate limit exceeded',
                retryAfterMs,
              );
              settleReject(error);
              return;
            }
            const err = new Error(typeof parsed.error === 'string' ? parsed.error : `hook send failed with status ${res.statusCode ?? 0}`) as Error & { statusCode?: number };
            err.statusCode = statusCode;
            settleReject(err);
            return;
          }
          settleResolve(parsed);
        } catch (err) {
          settleReject(err);
        }
      });
    });

    if (timeoutMs && timeoutMs > 0) {
      const failOnTimeout = (): void => {
        const timeoutErr = new Error(`hook request timed out after ${timeoutMs}ms`);
        settleReject(timeoutErr);
        req.destroy(timeoutErr);
      };
      wallClockTimer = setTimeout(failOnTimeout, timeoutMs);
      req.setTimeout(timeoutMs, failOnTimeout);
    }
    req.on('error', (err) => settleReject(err));
    req.write(data);
    req.end();
  });
}

export async function postHookSend(
  port: number,
  body: Record<string, unknown>,
  hookPath = '/send',
  senderSessionName?: string,
  timeoutMs?: number,
  acceptStructuredError = false,
  env: NodeJS.ProcessEnv = process.env,
  options?: { retryDelaysMs?: readonly number[]; retryTransientTransport?: boolean },
): Promise<Record<string, unknown>> {
  const retryDelaysMs = options?.retryDelaysMs
    ?? (options?.retryTransientTransport || hookPath === SHARED_MACHINE_AUTHORITY_HOOK_PATH
      ? DEFAULT_TRANSIENT_HOOK_RETRY_DELAYS_MS
      : []);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await postHookSendOnce(port, body, hookPath, senderSessionName, timeoutMs, acceptStructuredError, env);
    } catch (err) {
      if (attempt >= retryDelaysMs.length || !isTransientHookTransportError(err)) {
        throw err;
      }
      const rawDelay = Math.max(0, retryDelaysMs[attempt] ?? 0);
      const delayMs = timeoutMs && timeoutMs > 0 ? Math.min(rawDelay, timeoutMs) : rawDelay;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
}

async function readSessionRecordForHome(
  homeDir: string,
  sessionName: string,
): Promise<Pick<SessionRecord, 'state' | 'sessionInstanceId' | 'runtimeEpoch'> | undefined> {
  if (homeDir === imcodesStateDir(process.env)) {
    await loadStore({ probe: false });
    return getSession(sessionName);
  }
  const dbFile = join(homeDir, SESSION_DB_FILE);
  const reader = openSessionDbReadOnly(dbFile);
  try {
    if (reader && readSessionDbMeta(reader, SESSION_DB_META_LEGACY_IMPORT) === SESSION_DB_LEGACY_IMPORT_DONE) {
      const snapshot = readSessionStoreSnapshot(reader);
      const raw = snapshot.payloads.get(sessionName);
      if (!raw) return undefined;
      return JSON.parse(raw) as Pick<SessionRecord, 'state' | 'sessionInstanceId' | 'runtimeEpoch'>;
    }
  } finally {
    closeSessionDb(reader);
  }
  try {
    const rawJson = await readFile(join(homeDir, 'sessions.json'), 'utf8');
    const parsed = JSON.parse(rawJson) as { sessions?: Record<string, Pick<SessionRecord, 'state' | 'sessionInstanceId' | 'runtimeEpoch'>> };
    return parsed?.sessions?.[sessionName];
  } catch {
    return undefined;
  }
}

/**
 * Post a resource-owner-bound hook request, refreshing only a bumped epoch for
 * the exact session instance that owns this child.  A stale response is
 * retried only after the on-disk record proves the same instance still owns the
 * named session; never adopt a replacement that reuses the name.
 */
const latestOwnerRuntimeEpoch = new WeakMap<SessionResourceOwner, string>();

export function createResourceOwnerHookWithEpochRefresh(options: {
  resourceOwner: SessionResourceOwner;
  callerSessionName: string;
  hookPath: string;
  timeoutMs?: number;
  body?: Record<string, unknown>;
  staleRuntimeError: string;
  rejectStopped?: boolean;
  env?: NodeJS.ProcessEnv;
  requireHookPort: (operation: string) => Promise<number>;
}): ((body?: Record<string, unknown>) => Promise<Record<string, unknown>>) {
  const env = options.env ?? process.env;
  let runtimeEpoch = latestOwnerRuntimeEpoch.get(options.resourceOwner) ?? options.resourceOwner.runtimeEpoch;
  return async (body = {}) => {
    const sendOnce = () => options.requireHookPort(options.hookPath).then((port) => postHookSend(
      port,
      {
        ...body,
        sessionInstanceId: options.resourceOwner.sessionInstanceId,
        runtimeEpoch,
      },
      options.hookPath,
      options.callerSessionName,
      options.timeoutMs,
      false,
      env,
    ));

    try {
      const answer = await sendOnce();
      latestOwnerRuntimeEpoch.set(options.resourceOwner, runtimeEpoch);
      return answer;
    } catch (err) {
      if (!(err instanceof Error) || err.message !== options.staleRuntimeError) throw err;
      const fresh = await readSessionRecordForHome(imcodesStateDir(env), options.callerSessionName);
      if (!fresh
        || (options.rejectStopped && fresh.state === 'stopped')
        || fresh.sessionInstanceId !== options.resourceOwner.sessionInstanceId
        || !fresh.runtimeEpoch) {
        throw err;
      }
      runtimeEpoch = fresh.runtimeEpoch;
      latestOwnerRuntimeEpoch.set(options.resourceOwner, runtimeEpoch);
      return sendOnce();
    }
  };
}

/** Node access alone requires an explicit, coherent hook answer; an unknown reply must never borrow the daemon owner. */
export function sharedMachineAuthorityFromHookResponse(answer: Record<string, unknown>): string | null {
  if (answer.ok !== true || typeof answer.required !== 'boolean') throw new Error('shared_machine_authority_invalid_response');
  if (answer.required === false) {
    if (answer.authority == null) return null;
    if (
      answer.actorKind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER
      && typeof answer.authority === 'string'
      && answer.authority
    ) {
      return answer.authority;
    }
  }
  if (answer.required === true && typeof answer.authority === 'string' && answer.authority) return answer.authority;
  throw new Error('shared_machine_authority_invalid_response');
}

export interface CronAuthorityResolution {
  authority: string | null;
  restrictedExternalCli: boolean;
}

export interface TurnAuthorityState {
  authority: string | null;
  actorKind?: SharedMachineAuthorityActorKind;
  actorUserId?: string;
  isParticipantScoped: boolean;
}

export function turnAuthorityStateFromHookResponse(answer: Record<string, unknown>): TurnAuthorityState {
  const authority = sharedMachineAuthorityFromHookResponse(answer);
  const rawActorKind = answer.actorKind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER
    || answer.actorKind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT
    ? answer.actorKind
    : undefined;
  const isParticipantScoped = answer.required === true
    || answer.isParticipantScoped === true
    || rawActorKind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT;
  const actorUserId = typeof answer.actorUserId === 'string' && answer.actorUserId.trim()
    ? answer.actorUserId.trim()
    : undefined;
  return {
    authority,
    ...(rawActorKind ? { actorKind: rawActorKind } : {}),
    ...(actorUserId ? { actorUserId } : {}),
    isParticipantScoped,
  };
}

export function cronAuthorityFromHookResponse(answer: Record<string, unknown>): CronAuthorityResolution {
  if (
    answer.ok === true
    && answer.required === true
    && answer.actorKind === SHARED_MACHINE_AUTHORITY_EXTERNAL_CLI_ACTOR_KIND
    && answer.authority == null
  ) {
    return { authority: null, restrictedExternalCli: true };
  }
  return {
    authority: sharedMachineAuthorityFromHookResponse(answer),
    restrictedExternalCli: false,
  };
}

export function hasSessionContextEnv(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(
    env[IMCODES_SESSION_ENV]?.trim()
    || env[IMCODES_DAEMON_SESSION_NAME_ENV]?.trim()
    || env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]?.trim()
    || env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]?.trim()
    || env[HOOK_SESSION_CREDENTIAL_ENV]?.trim(),
  );
}

interface SessionAuthorityLoaderOptions {
  env?: Record<string, string | undefined>;
  callerSessionName?: string | null;
  resourceOwner?: SessionResourceOwner | null;
  resolveHookAuthority?: typeof resolveHookAuthority;
  requireHookPort?: (operation: string) => Promise<number>;
}

function resolveSessionAuthorityPostHook(
  options: SessionAuthorityLoaderOptions,
): ((body?: Record<string, unknown>) => Promise<Record<string, unknown>>) | 'outside' | 'incomplete' {
  const env = (options.env ?? process.env) as NodeJS.ProcessEnv;
  const effectiveOwner = options.resourceOwner !== undefined
    ? options.resourceOwner
    : sessionResourceOwnerFromEnv(env);
  const callerName = options.callerSessionName?.trim() || effectiveOwner?.sessionName || '';
  const inSessionContext = Boolean(effectiveOwner || callerName || hasSessionContextEnv(env));
  if (!inSessionContext) return 'outside';
  if (!effectiveOwner || !callerName) return 'incomplete';

  const resolveAuthority = options.resolveHookAuthority ?? resolveHookAuthority;
  const requireHookPort = options.requireHookPort ?? (async (operation: string): Promise<number> => {
    const resolution = await resolveAuthority({ home: imcodesStateDir(env) });
    if (resolution.ok) return resolution.port;
    throw new HookAuthorityUnavailableError(resolution.reason, operation, resolution.detail);
  });

  return createResourceOwnerHookWithEpochRefresh({
    resourceOwner: effectiveOwner,
    callerSessionName: callerName,
    hookPath: SHARED_MACHINE_AUTHORITY_HOOK_PATH,
    timeoutMs: SHARED_MACHINE_AUTHORITY_REQUEST_TIMEOUT_MS,
    staleRuntimeError: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR,
    rejectStopped: true,
    env,
    requireHookPort,
  });
}

/**
 * Shared CLI + MCP default resolver for `X-IMCodes-Shared-Machine-Authority`.
 * - Outside any managed session context: returns `null` (explicit owner operation).
 * - Inside a session/delegation context: fails closed if sessionInstanceId/runtimeEpoch
 *   are missing, if daemon hook authority lookup fails, if the session is stopped, or
 *   if the daemon returns an invalid authority reply.
 */
export function createSessionSharedMachineAuthorityLoader(
  options: SessionAuthorityLoaderOptions = {},
): () => Promise<string | null> {
  const postHook = resolveSessionAuthorityPostHook(options);
  if (postHook === 'outside') return async () => null;
  if (postHook === 'incomplete') {
    return async () => {
      throw new Error('shared_machine_authority_incomplete_session_context');
    };
  }
  return async () => sharedMachineAuthorityFromHookResponse(await postHook());
}

/**
 * Cron-specific authority loader: preserves fail-closed denial for mixed/web-participant
 * turns while recognizing pure external-CLI restricted turns so they can create
 * restricted (non-owner) cron jobs.
 */
export function createSessionCronAuthorityLoader(
  options: SessionAuthorityLoaderOptions = {},
): () => Promise<CronAuthorityResolution> {
  const postHook = resolveSessionAuthorityPostHook(options);
  if (postHook === 'outside') return async () => ({ authority: null, restrictedExternalCli: false });
  if (postHook === 'incomplete') {
    return async () => {
      throw new Error('shared_machine_authority_incomplete_session_context');
    };
  }
  return async () => cronAuthorityFromHookResponse(await postHook({ purpose: SHARED_MACHINE_AUTHORITY_CRON_PURPOSE }));
}

/**
 * Authoritative live turn actor + authority loader for daemon-hosted MCP proxies.
 * Resolves both delegation token and current turn actorUserId from the daemon hook
 * so long-lived stdio backends follow turn transitions rather than startup env.
 */
export function createSessionTurnAuthorityStateLoader(
  options: SessionAuthorityLoaderOptions = {},
): () => Promise<TurnAuthorityState> {
  const postHook = resolveSessionAuthorityPostHook(options);
  if (postHook === 'outside') return async () => ({ authority: null, isParticipantScoped: false });
  if (postHook === 'incomplete') {
    return async () => {
      throw new Error('shared_machine_authority_incomplete_session_context');
    };
  }
  return async () => turnAuthorityStateFromHookResponse(await postHook());
}

export type RefreshSharedMachineAuthorityResult =
  | { retry: true; authority: string | null }
  | { retry: false; reason?: string };

export type RefreshSharedMachineAuthorityFn = (
  usedAuthority: string | null,
) => Promise<RefreshSharedMachineAuthorityResult>;

export function sharedMachineAuthorityRefreshFromHookResponse(
  answer: Record<string, unknown>,
): RefreshSharedMachineAuthorityResult {
  if (answer.ok !== true || typeof answer.retry !== 'boolean') {
    throw new Error('shared_machine_authority_invalid_response');
  }
  if (!answer.retry) {
    return {
      retry: false,
      ...(typeof answer.reason === 'string' && answer.reason ? { reason: answer.reason } : {}),
    };
  }
  if (answer.authority === undefined || answer.authority === null) {
    return { retry: true, authority: null };
  }
  if (typeof answer.authority === 'string' && answer.authority.trim()) {
    return { retry: true, authority: answer.authority.trim() };
  }
  throw new Error('shared_machine_authority_invalid_response');
}

export function createSessionSharedMachineAuthorityRefresher(
  options: SessionAuthorityLoaderOptions = {},
): RefreshSharedMachineAuthorityFn {
  const env = options.env ?? process.env;
  const callerName = options.callerSessionName?.trim()
    || env[IMCODES_DAEMON_SESSION_NAME_ENV]?.trim()
    || env[IMCODES_SESSION_ENV]?.trim()
    || '';
  const effectiveOwner = options.resourceOwner ?? sessionResourceOwnerFromEnv(env);
  if (!callerName) {
    if (!effectiveOwner) {
      return async () => ({ retry: false, reason: 'outside_session' });
    }
    return async () => ({ retry: false, reason: 'shared_machine_authority_incomplete_session_context' });
  }
  if (!effectiveOwner || effectiveOwner.sessionName !== callerName) {
    return async () => ({ retry: false, reason: 'shared_machine_authority_incomplete_session_context' });
  }
  const resolveAuthority = options.resolveHookAuthority ?? resolveHookAuthority;
  const requireHookPort = options.requireHookPort ?? (async (operation: string): Promise<number> => {
    const resolution = await resolveAuthority({ home: imcodesStateDir(env) });
    if (resolution.ok) return resolution.port;
    throw new HookAuthorityUnavailableError(resolution.reason, operation, resolution.detail);
  });
  return async (usedAuthority: string | null) => {
    if (!usedAuthority || !usedAuthority.trim()) {
      return { retry: false, reason: 'no_stale_authority' };
    }
    try {
      const port = await requireHookPort(SHARED_MACHINE_AUTHORITY_REFRESH_HOOK_PATH);
      const pinnedEpoch = latestOwnerRuntimeEpoch.get(effectiveOwner) ?? effectiveOwner.runtimeEpoch;
      const answer = await postHookSend(
        port,
        {
          usedAuthority: usedAuthority.trim(),
          sessionInstanceId: effectiveOwner.sessionInstanceId,
          runtimeEpoch: pinnedEpoch,
        },
        SHARED_MACHINE_AUTHORITY_REFRESH_HOOK_PATH,
        callerName,
        SHARED_MACHINE_AUTHORITY_REQUEST_TIMEOUT_MS,
        false,
        env as NodeJS.ProcessEnv,
      );
      return sharedMachineAuthorityRefreshFromHookResponse(answer);
    } catch {
      return { retry: false, reason: 'refresh_hook_failed' };
    }
  };
}

export function isSharedMachineAuthorityInvalidationResponse(
  res: { status: number; headers?: { get?: (name: string) => string | null } },
  body?: unknown,
): boolean {
  if (res.status !== 403) return false;
  if (res.headers?.get?.(AUTHORITY_DENIAL_HEADER)?.trim() === TURN_AUTHORITY_INVALIDATED_REASON) {
    return true;
  }
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    if (isSharedMachineAuthorityInvalidationReason(record.reason)) return true;
    if (isSharedMachineAuthorityInvalidationReason(record.error)) return true;
  }
  return false;
}

export async function readSharedMachineAuthorityInvalidationFromResponse(
  res: {
    status: number;
    headers?: { get?: (name: string) => string | null };
    clone?: () => { json?: () => Promise<unknown> };
  },
): Promise<boolean> {
  if (res.status !== 403) return false;
  if (isSharedMachineAuthorityInvalidationResponse(res)) return true;
  if (typeof res.clone === 'function') {
    try {
      const body = await res.clone().json?.();
      return isSharedMachineAuthorityInvalidationResponse(res, body);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Resolve authority, execute one attempt, and if it failed with a server-confirmed
 * authority invalidation (HTTP 403), run at most ONE owner-only refresh/eviction
 * + retry cycle. Participant turns and permanent policy denials never retry.
 */
export async function withSharedMachineAuthorityRetry<T>(
  options: {
    loadSharedMachineAuthority?: () => Promise<string | null>;
    refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
    initialAuthority?: string | null;
  },
  attempt: (authority: string | null) => Promise<{ result: T; authorityInvalidated: boolean }>,
): Promise<T> {
  const initialAuthority = options.initialAuthority !== undefined
    ? options.initialAuthority
    : await resolveDaemonSharedMachineAuthority(options.loadSharedMachineAuthority);
  const first = await attempt(initialAuthority);
  if (!first.authorityInvalidated || initialAuthority === null) return first.result;

  let retryPlan: RefreshSharedMachineAuthorityResult;
  if (options.refreshSharedMachineAuthority) {
    retryPlan = await options.refreshSharedMachineAuthority(initialAuthority);
  } else if (options.loadSharedMachineAuthority) {
    try {
      const reloaded = await resolveDaemonSharedMachineAuthority(options.loadSharedMachineAuthority);
      retryPlan = reloaded && reloaded !== initialAuthority
        ? { retry: true, authority: reloaded }
        : { retry: false };
    } catch {
      retryPlan = { retry: false };
    }
  } else {
    retryPlan = { retry: false };
  }

  if (!retryPlan.retry) return first.result;
  const second = await attempt(retryPlan.authority);
  return second.result;
}
