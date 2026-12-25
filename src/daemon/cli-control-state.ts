import { join } from 'node:path';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import type { CliControlRuntimeStatus } from '../../shared/cli-control.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { loadCredentials } from '../bind/bind-flow.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { isRealImcodesPath, isUnderTestRunner } from '../util/test-home-guard.js';
import { getActiveServerLink } from './active-server-link.js';

type ServerCredentials = NonNullable<Awaited<ReturnType<typeof loadCredentials>>>;

/**
 * Maximum age of a positive `cliControlEnabled = true` cache entry without fresh
 * authoritative confirmation from the server.
 */
export const CLI_CONTROL_POSITIVE_CACHE_TTL_MS = 15_000;
export const CLI_CONTROL_RECOVERY_BACKOFF_MS = [2_000, 5_000, 10_000, 15_000, 15_000] as const;

/**
 * In-memory daemon mirror of `servers.cli_control_enabled` and `sharedHost`.
 *
 * Security model:
 * - The server (`server/src/share/shared-machine-authority.ts` + `host-cli-control.ts`)
 *   is the sole authoritative security boundary enforcing `cli_control_enabled`,
 *   `cli_control_team_ids`, shared-host rejection of absent headers, and participant tokens.
 * - Daemon NEVER locally blocks turns with `403 shared_machine_authority_unavailable`
 *   based on 15s lease expiry, `unconfirmed`/`stale` status, or non-human mixed trees.
 * - This module keeps lightweight policy sync for UI status reporting (`active`/`disabled`)
 *   and `sharedHost` metadata for local `session-identity` checks.
 */
let cliControlPolicyEnabled = false;
let cliControlConfirmationFailed = false;
let cliControlGeneration = 0;
let sharedHostPolicy = true;
let sharedHostConfirmedState: 'unknown' | 'shared' | 'unshared' = 'unknown';
let sharedHostConfirmationFailed = false;
let policyRecoveryNeeded = false;
let lastReportedStatus: CliControlRuntimeStatus = 'disabled';
let inflightRefresh: { gen: number; promise: Promise<boolean> } | null = null;
let recoveryTimer: ReturnType<typeof setTimeout> | null = null;

function clearRecoveryTimer(): void {
  if (recoveryTimer) {
    clearTimeout(recoveryTimer);
    recoveryTimer = null;
  }
}

export function isDaemonCliControlNeedsRecovery(): boolean {
  return cliControlConfirmationFailed || sharedHostConfirmationFailed || policyRecoveryNeeded;
}

export function getDaemonCliControlRuntimeStatus(_now = Date.now()): CliControlRuntimeStatus {
  return cliControlPolicyEnabled ? 'active' : 'disabled';
}

export type DaemonSharedHostConfirmedState = 'unknown' | 'shared' | 'unshared';

export function isDaemonHostShared(): boolean {
  return sharedHostPolicy;
}

export function isDaemonHostConfirmedShared(): boolean {
  return sharedHostConfirmedState === 'shared';
}

export function getDaemonSharedHostConfirmedState(): DaemonSharedHostConfirmedState {
  return sharedHostConfirmedState;
}

/**
 * Resolve whether canonical (user / synced project) identity mutations must be restricted
 * on this host:
 * - Confirmed `'shared'`: restricted (`true`).
 * - Confirmed `'unshared'`: allowed (`false`).
 * - `'unknown'`:
 *   - Unbound local machines (no `server.json` credentials) preserve existing local semantics (`false`).
 *   - Bound machines attempt one bounded confirmation via `refreshDaemonCliControlState`
 *     (`/api/server/:id/cli-control/daemon`) and fail closed (`true`) unless explicitly `'unshared'`.
 */
export async function resolveBoundHostIdentityRestricted(
  options?: CliControlRefreshOptions & { timeoutMs?: number },
): Promise<{ restricted: boolean; state: DaemonSharedHostConfirmedState; bound: boolean }> {
  if (sharedHostConfirmedState === 'shared') {
    return { restricted: true, state: 'shared', bound: true };
  }
  if (sharedHostConfirmedState === 'unshared') {
    return { restricted: false, state: 'unshared', bound: true };
  }
  const defaultLoadCreds = async () => {
    if (isUnderTestRunner() && isRealImcodesPath(join(resolveImcodesHome(), 'server.json'))) {
      return null;
    }
    return loadCredentials();
  };
  const creds = await (options?.loadCreds ?? defaultLoadCreds)().catch(() => null);
  const bound = Boolean(creds?.serverId && creds?.token && creds?.workerUrl);
  if (!bound) {
    return { restricted: false, state: 'unknown', bound: false };
  }
  const timeoutMs = options?.timeoutMs ?? 2_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      refreshDaemonCliControlState(options).catch(() => false),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const latestState = getDaemonSharedHostConfirmedState();
  if (latestState === 'unshared') {
    return { restricted: false, state: 'unshared', bound: true };
  }
  return {
    restricted: true,
    state: latestState,
    bound: true,
  };
}

export function isUnsharedHostCliBypassActive(_now = Date.now()): boolean {
  return sharedHostPolicy === false && !sharedHostConfirmationFailed;
}

function publishCliControlStatusIfChanged(now = Date.now(), force = false): void {
  const next = getDaemonCliControlRuntimeStatus(now);
  if (!force && next === lastReportedStatus) return;
  lastReportedStatus = next;
  try {
    const link = getActiveServerLink();
    if (link && (!link.isConnected || link.isConnected())) {
      link.trySend?.({ type: DAEMON_MSG.CLI_CONTROL_STATUS, status: next });
    }
  } catch {
    // Best-effort status hint; runtime checks remain fail-closed locally.
  }
}

export function isDaemonCliControlEnabled(_now = Date.now()): boolean {
  return cliControlPolicyEnabled;
}

export function setDaemonCliControlEnabled(
  enabled: boolean,
  options?: { now?: number; sharedHost?: boolean },
): void {
  cliControlGeneration += 1;
  inflightRefresh = null;
  clearRecoveryTimer();
  policyRecoveryNeeded = false;
  const now = options?.now ?? Date.now();
  if (enabled === true) {
    cliControlPolicyEnabled = true;
    cliControlConfirmationFailed = false;
  } else {
    cliControlPolicyEnabled = false;
    cliControlConfirmationFailed = false;
  }
  if (options?.sharedHost === false) {
    sharedHostPolicy = false;
    sharedHostConfirmedState = 'unshared';
    sharedHostConfirmationFailed = false;
  } else {
    sharedHostPolicy = true;
    sharedHostConfirmedState = options?.sharedHost === true ? 'shared' : 'unknown';
    sharedHostConfirmationFailed = false;
  }
  publishCliControlStatusIfChanged(now, true);
}

export function resetDaemonCliControlState(): void {
  cliControlGeneration += 1;
  inflightRefresh = null;
  clearRecoveryTimer();
  policyRecoveryNeeded = false;
  cliControlPolicyEnabled = false;
  cliControlConfirmationFailed = false;
  sharedHostPolicy = true;
  sharedHostConfirmedState = 'unknown';
  sharedHostConfirmationFailed = false;
  lastReportedStatus = 'disabled';
}

export type CliControlRefreshOptions = {
  loadCreds?: () => Promise<ServerCredentials | null>;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

function scheduleRecoveryRetry(
  startGen: number,
  attempt: number,
  options?: CliControlRefreshOptions,
): void {
  clearRecoveryTimer();
  const link = getActiveServerLink();
  if (link?.isConnected && !link.isConnected()) return;
  if (!options?.fetchImpl && link?.isConnected?.() !== true) return;
  const delayMs = CLI_CONTROL_RECOVERY_BACKOFF_MS[Math.min(attempt, CLI_CONTROL_RECOVERY_BACKOFF_MS.length - 1)]!;
  recoveryTimer = setTimeout(() => {
    recoveryTimer = null;
    if (cliControlGeneration !== startGen) return;
    const activeLink = getActiveServerLink();
    if (activeLink?.isConnected && !activeLink.isConnected()) return;
    if (!isDaemonCliControlNeedsRecovery()) return;
    void runCliControlRefresh(options, attempt + 1);
  }, delayMs);
  recoveryTimer.unref?.();
}

function runCliControlRefresh(
  options?: CliControlRefreshOptions,
  recoveryAttempt = 0,
): Promise<boolean> {
  const startGen = cliControlGeneration;
  if (!options && inflightRefresh && inflightRefresh.gen === startGen) {
    return inflightRefresh.promise;
  }
  const nowFn = options?.now ?? Date.now;
  const run = async (): Promise<boolean> => {
    const revokePolicy = (): false => {
      const now = nowFn();
      if (cliControlGeneration === startGen) {
        clearRecoveryTimer();
        policyRecoveryNeeded = false;
        cliControlPolicyEnabled = false;
        cliControlConfirmationFailed = false;
        sharedHostPolicy = true;
        sharedHostConfirmedState = 'unknown';
        sharedHostConfirmationFailed = false;
        publishCliControlStatusIfChanged(now);
      }
      return false;
    };
    const markUnconfirmed = (transientFailure: boolean): false => {
      const now = nowFn();
      if (cliControlGeneration === startGen) {
        cliControlConfirmationFailed = cliControlPolicyEnabled;
        sharedHostConfirmationFailed = !sharedHostPolicy;
        if (transientFailure) {
          policyRecoveryNeeded = true;
        }
        publishCliControlStatusIfChanged(now);
        if (transientFailure && isDaemonCliControlNeedsRecovery()) {
          scheduleRecoveryRetry(startGen, recoveryAttempt, options);
        }
      }
      return false;
    };
    const creds = await (options?.loadCreds ?? loadCredentials)().catch(() => null);
    if (!creds?.serverId || !creds.token || !creds.workerUrl) {
      return markUnconfirmed(false);
    }
    const doFetch = options?.fetchImpl ?? fetch;
    try {
      const base = creds.workerUrl.replace(/\/+$/, '');
      const res = await doFetch(
        `${base}/api/server/${encodeURIComponent(creds.serverId)}/cli-control/daemon`,
        { headers: daemonServerAuthHeaders({ serverId: creds.serverId, token: creds.token }) },
      );
      if (cliControlGeneration !== startGen) {
        return isDaemonCliControlEnabled(nowFn());
      }
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        return revokePolicy();
      }
      if (!res.ok) {
        return markUnconfirmed(true);
      }
      const data = await res.json().catch(() => null) as {
        ok?: unknown;
        serverId?: unknown;
        enabled?: unknown;
        sharedHost?: unknown;
        personalSharesPresent?: unknown;
      } | null;
      if (cliControlGeneration !== startGen) {
        return isDaemonCliControlEnabled(nowFn());
      }
      if (data?.ok === true && typeof data.serverId === 'string' && data.serverId !== creds.serverId) {
        return revokePolicy();
      }
      if (data?.ok === true && data.serverId === creds.serverId && typeof data.enabled === 'boolean') {
        clearRecoveryTimer();
        policyRecoveryNeeded = false;
        const now = nowFn();
        const nextSharedHost = data.sharedHost === false ? false : true;
        if (!nextSharedHost) {
          sharedHostPolicy = false;
          sharedHostConfirmedState = 'unshared';
          sharedHostConfirmationFailed = false;
        } else {
          sharedHostPolicy = true;
          sharedHostConfirmedState = typeof data.sharedHost === 'boolean' ? 'shared' : 'unknown';
          sharedHostConfirmationFailed = false;
        }
        if (data.enabled) {
          cliControlPolicyEnabled = true;
          cliControlConfirmationFailed = false;
          publishCliControlStatusIfChanged(now);
          return true;
        }
        cliControlPolicyEnabled = false;
        cliControlConfirmationFailed = false;
        publishCliControlStatusIfChanged(now);
        return false;
      }
      return markUnconfirmed(true);
    } catch {
      return markUnconfirmed(true);
    }
  };
  const promise = run().finally(() => {
    if (inflightRefresh?.promise === promise) {
      inflightRefresh = null;
    }
  });
  inflightRefresh = { gen: startGen, promise };
  return promise;
}

export async function refreshDaemonCliControlState(options?: CliControlRefreshOptions): Promise<boolean> {
  return runCliControlRefresh(options, 0);
}

export type CliControlVerifyResult =
  | boolean
  | { enabled: boolean; sharedHost?: boolean; personalSharesPresent?: boolean };

export type CliControlVerifyOptions = CliControlRefreshOptions & {
  verifyCliControl?: () => Promise<CliControlVerifyResult>;
};

/**
 * Best-effort sync with the server without ever blocking locally.
 * The server (`server/src/share/`) is the sole authoritative security boundary.
 */
export async function verifyDaemonCliControlEnabledForExternalTurn(
  options?: CliControlVerifyOptions,
): Promise<boolean> {
  const nowFn = options?.now ?? Date.now;
  if (options?.verifyCliControl) {
    const startGen = cliControlGeneration;
    let raw: CliControlVerifyResult = false;
    let threw = false;
    try {
      raw = await options.verifyCliControl();
    } catch {
      threw = true;
      raw = false;
    }
    const now = nowFn();
    if (cliControlGeneration === startGen) {
      if (threw) {
        cliControlConfirmationFailed = cliControlPolicyEnabled;
        sharedHostConfirmationFailed = !sharedHostPolicy;
        policyRecoveryNeeded = true;
      } else if (typeof raw === 'object' && raw !== null) {
        clearRecoveryTimer();
        policyRecoveryNeeded = false;
        const nextEnabled = raw.enabled === true;
        const nextSharedHost = raw.sharedHost === false ? false : true;
        cliControlPolicyEnabled = nextEnabled;
        cliControlConfirmationFailed = false;
        if (!nextSharedHost) {
          sharedHostPolicy = false;
          sharedHostConfirmedState = 'unshared';
          sharedHostConfirmationFailed = false;
        } else {
          sharedHostPolicy = true;
          sharedHostConfirmedState = typeof raw.sharedHost === 'boolean' ? 'shared' : 'unknown';
          sharedHostConfirmationFailed = false;
        }
      } else {
        clearRecoveryTimer();
        policyRecoveryNeeded = false;
        const ok = raw === true;
        cliControlPolicyEnabled = ok;
        cliControlConfirmationFailed = false;
      }
      publishCliControlStatusIfChanged(now);
      if (threw && isDaemonCliControlNeedsRecovery()) {
        scheduleRecoveryRetry(startGen, 0, options);
      }
    }
  }
  return true;
}

/**
 * Daemon no longer blocks absent-owner fallback locally; server PostgreSQL
 * enforces `cli_control_enabled`, `cli_control_team_ids`, and shared-host access.
 */
export async function verifyDaemonAbsentOwnerOfflineFallbackAllowed(
  options?: CliControlVerifyOptions,
): Promise<boolean> {
  await verifyDaemonCliControlEnabledForExternalTurn(options);
  return true;
}

export type TurnParticipantSummary = {
  actorUserId?: string | null;
  authority?: string | null;
  pureExternalCli?: boolean;
  hasHumanParticipant?: boolean;
} | null;

/**
 * True when any active (non-stopped) managed session currently has a real
 * shared-session human collaborator turn (never counting `IMCODES_EXTERNAL_CLI_SENDER`
 * or pure local external-CLI mixed states flagged with `hasHumanParticipant === false`).
 */
export function hasActiveSharedParticipantTurnInSessions(
  sessions: ReadonlyArray<{ name: string; state?: string | null }>,
  readTurn: (sessionName: string) => TurnParticipantSummary,
): boolean {
  return sessions.some((session) => {
    if (session.state === 'stopped') return false;
    const turn = readTurn(session.name);
    return turn !== null
      && turn.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER
      && turn.hasHumanParticipant !== false;
  });
}

/**
 * Synchronous check: true when a turn carries no server-minted authority token
 * and no real shared human collaborator turn is active on the host.
 */
export function isCliControlExternalTurnBypassable(
  turn: TurnParticipantSummary | undefined,
  sessions: ReadonlyArray<{ name: string; state?: string | null }>,
  readTurn: (sessionName: string) => TurnParticipantSummary,
  _options?: { now?: number },
): boolean {
  if (!turn || turn.authority) return false;
  return !hasActiveSharedParticipantTurnInSessions(sessions, readTurn);
}

/**
 * Async check: daemon no longer blocks non-human/absent-token turns locally;
 * only real human shared collaborator turns stay scoped to their participant turn.
 */
export async function verifyCliControlExternalTurnBypassable(
  resolveTurn: TurnParticipantSummary | undefined | (() => TurnParticipantSummary | undefined),
  getSessions: ReadonlyArray<{ name: string; state?: string | null }> | (() => ReadonlyArray<{ name: string; state?: string | null }>),
  readTurn: (sessionName: string) => TurnParticipantSummary,
  _options?: CliControlVerifyOptions,
): Promise<boolean> {
  const currentTurn = typeof resolveTurn === 'function' ? resolveTurn() : resolveTurn;
  const currentSessions = typeof getSessions === 'function' ? getSessions() : getSessions;
  return isCliControlExternalTurnBypassable(currentTurn, currentSessions, readTurn);
}
