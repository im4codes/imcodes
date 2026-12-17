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
 * In-memory daemon mirror of `servers.cli_control_enabled`.
 *
 * Security invariants:
 * - Always starts `false` (fail-closed) and is NEVER writable by daemon local APIs or files.
 * - Explicitly separates persistent server policy (`cliControlPolicyEnabled`) from live
 *   lease validity (`cliControlConfirmedAt` <= TTL and `!cliControlConfirmationFailed`).
 * - Positive live authorization expires cleanly after `CLI_CONTROL_POSITIVE_CACHE_TTL_MS`
 *   into `'stale'` (re-confirmed on demand with the server during normal idle) or enters
 *   `'unconfirmed'` (strictly fail-closed until re-confirmed) when authoritative confirmation fails.
 * - Reset to `'disabled'` immediately on WS disconnect / explicit revocation / 401|403|404.
 */
let cliControlPolicyEnabled = false;
let cliControlConfirmationFailed = false;
let cliControlGeneration = 0;
let cliControlConfirmedAt = 0;
let sharedHostPolicy = true;
let sharedHostConfirmedState: 'unknown' | 'shared' | 'unshared' = 'unknown';
let sharedHostConfirmationFailed = false;
let sharedHostConfirmedAt = 0;
let personalSharesPresentPolicy: boolean | null = null;
let personalSharesConfirmedAt = 0;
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

function isTimestampWithinLeaseTtl(confirmedAt: number, now: number): boolean {
  return confirmedAt > 0
    && now - confirmedAt <= CLI_CONTROL_POSITIVE_CACHE_TTL_MS
    && now >= confirmedAt - 60_000;
}

function isWithinLeaseTtl(now: number): boolean {
  return isTimestampWithinLeaseTtl(cliControlConfirmedAt, now);
}

export function getDaemonCliControlRuntimeStatus(now = Date.now()): CliControlRuntimeStatus {
  if (!cliControlPolicyEnabled) return 'disabled';
  if (cliControlConfirmationFailed) return 'unconfirmed';
  return isWithinLeaseTtl(now) ? 'active' : 'stale';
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

export function isUnsharedHostCliBypassActive(now = Date.now()): boolean {
  return sharedHostPolicy === false
    && !sharedHostConfirmationFailed
    && isTimestampWithinLeaseTtl(sharedHostConfirmedAt, now);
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

export function isDaemonCliControlEnabled(now = Date.now()): boolean {
  const status = getDaemonCliControlRuntimeStatus(now);
  if (status === 'stale') {
    publishCliControlStatusIfChanged(now);
  }
  return status === 'active';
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
    cliControlConfirmedAt = now;
  } else {
    cliControlPolicyEnabled = false;
    cliControlConfirmationFailed = false;
    cliControlConfirmedAt = 0;
  }
  if (options?.sharedHost === false) {
    sharedHostPolicy = false;
    sharedHostConfirmedState = 'unshared';
    sharedHostConfirmationFailed = false;
    sharedHostConfirmedAt = now;
  } else {
    sharedHostPolicy = true;
    sharedHostConfirmedState = options?.sharedHost === true ? 'shared' : 'unknown';
    sharedHostConfirmationFailed = false;
    sharedHostConfirmedAt = 0;
  }
  personalSharesPresentPolicy = typeof (options as { personalSharesPresent?: unknown } | undefined)?.personalSharesPresent === 'boolean'
    ? Boolean((options as { personalSharesPresent?: boolean }).personalSharesPresent)
    : null;
  personalSharesConfirmedAt = personalSharesPresentPolicy !== null ? now : 0;
  publishCliControlStatusIfChanged(now, true);
}

export function resetDaemonCliControlState(): void {
  cliControlGeneration += 1;
  inflightRefresh = null;
  clearRecoveryTimer();
  policyRecoveryNeeded = false;
  cliControlPolicyEnabled = false;
  cliControlConfirmationFailed = false;
  cliControlConfirmedAt = 0;
  sharedHostPolicy = true;
  sharedHostConfirmedState = 'unknown';
  sharedHostConfirmationFailed = false;
  sharedHostConfirmedAt = 0;
  personalSharesPresentPolicy = null;
  personalSharesConfirmedAt = 0;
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
  if (attempt >= CLI_CONTROL_RECOVERY_BACKOFF_MS.length) return;
  const link = getActiveServerLink();
  if (link?.isConnected && !link.isConnected()) return;
  if (!options?.fetchImpl && link?.isConnected?.() !== true) return;
  const delayMs = CLI_CONTROL_RECOVERY_BACKOFF_MS[attempt]!;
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
        cliControlConfirmedAt = 0;
        sharedHostPolicy = true;
        sharedHostConfirmedState = 'unknown';
        sharedHostConfirmationFailed = false;
        sharedHostConfirmedAt = 0;
        personalSharesPresentPolicy = null;
        personalSharesConfirmedAt = 0;
        publishCliControlStatusIfChanged(now);
      }
      return false;
    };
    const markUnconfirmed = (transientFailure: boolean): false => {
      const now = nowFn();
      if (cliControlGeneration === startGen) {
        cliControlConfirmationFailed = cliControlPolicyEnabled;
        cliControlConfirmedAt = 0;
        sharedHostConfirmationFailed = !sharedHostPolicy;
        sharedHostConfirmedAt = 0;
        personalSharesPresentPolicy = null;
        personalSharesConfirmedAt = 0;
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
      if (data?.ok === true && data.serverId === creds.serverId && typeof data.enabled === 'boolean') {
        clearRecoveryTimer();
        policyRecoveryNeeded = false;
        const now = nowFn();
        const nextSharedHost = data.sharedHost === false ? false : true;
        if (!nextSharedHost) {
          sharedHostPolicy = false;
          sharedHostConfirmedState = 'unshared';
          sharedHostConfirmationFailed = false;
          sharedHostConfirmedAt = now;
        } else {
          sharedHostPolicy = true;
          sharedHostConfirmedState = typeof data.sharedHost === 'boolean' ? 'shared' : 'unknown';
          sharedHostConfirmationFailed = false;
          sharedHostConfirmedAt = 0;
        }
        personalSharesPresentPolicy = typeof data.personalSharesPresent === 'boolean'
          ? data.personalSharesPresent
          : (nextSharedHost ? null : false);
        personalSharesConfirmedAt = personalSharesPresentPolicy !== null ? now : 0;
        if (data.enabled) {
          cliControlPolicyEnabled = true;
          cliControlConfirmationFailed = false;
          cliControlConfirmedAt = now;
          publishCliControlStatusIfChanged(now);
          return true;
        }
        cliControlPolicyEnabled = false;
        cliControlConfirmationFailed = false;
        cliControlConfirmedAt = 0;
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
 * Re-verify authoritative server state before allowing a sensitive external-CLI action.
 * - If both CLI control policy is `'disabled'`/`'unconfirmed'` AND host is shared/unconfirmed
 *   (`sharedHost !== false` or confirmation failed), fails closed immediately until explicitly
 *   re-confirmed by the server/user or reconnect.
 * - If CLI control is `'active'`/`'stale'`, OR server previously confirmed an unshared host
 *   (`sharedHost === false` without confirmation failure), re-confirms live with the server
 *   so personal unshared hosts work seamlessly and any new share immediately tightens control.
 */
export async function verifyDaemonCliControlEnabledForExternalTurn(
  options?: CliControlVerifyOptions,
): Promise<boolean> {
  const nowFn = options?.now ?? Date.now;
  let awaitedInflightRefresh = false;
  const initialStatus = getDaemonCliControlRuntimeStatus(nowFn());
  const initialUnsharedEligible = sharedHostPolicy === false && !sharedHostConfirmationFailed;
  if (
    initialStatus === 'disabled'
    && !initialUnsharedEligible
    && inflightRefresh
    && inflightRefresh.gen === cliControlGeneration
  ) {
    awaitedInflightRefresh = true;
    await inflightRefresh.promise.catch(() => false);
  }
  const status = getDaemonCliControlRuntimeStatus(nowFn());
  const cliControlEligible = status !== 'disabled' && status !== 'unconfirmed';
  const unsharedEligible = sharedHostPolicy === false && !sharedHostConfirmationFailed;
  if (!cliControlEligible && !unsharedEligible) {
    return false;
  }
  if (awaitedInflightRefresh && !options?.verifyCliControl) {
    const checkNow = nowFn();
    return isDaemonCliControlEnabled(checkNow) || isUnsharedHostCliBypassActive(checkNow);
  }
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
        cliControlConfirmedAt = 0;
        sharedHostConfirmationFailed = !sharedHostPolicy;
        sharedHostConfirmedAt = 0;
        personalSharesPresentPolicy = null;
        personalSharesConfirmedAt = 0;
        policyRecoveryNeeded = true;
      } else if (typeof raw === 'object' && raw !== null) {
        clearRecoveryTimer();
        policyRecoveryNeeded = false;
        const nextEnabled = raw.enabled === true;
        const nextSharedHost = raw.sharedHost === false ? false : true;
        if (nextEnabled) {
          cliControlPolicyEnabled = true;
          cliControlConfirmationFailed = false;
          cliControlConfirmedAt = now;
        } else {
          cliControlPolicyEnabled = false;
          cliControlConfirmationFailed = false;
          cliControlConfirmedAt = 0;
        }
        if (!nextSharedHost) {
          sharedHostPolicy = false;
          sharedHostConfirmedState = 'unshared';
          sharedHostConfirmationFailed = false;
          sharedHostConfirmedAt = now;
        } else {
          sharedHostPolicy = true;
          sharedHostConfirmedState = typeof raw.sharedHost === 'boolean' ? 'shared' : 'unknown';
          sharedHostConfirmationFailed = false;
          sharedHostConfirmedAt = 0;
        }
        personalSharesPresentPolicy = typeof raw.personalSharesPresent === 'boolean'
          ? raw.personalSharesPresent
          : (nextSharedHost ? null : false);
        personalSharesConfirmedAt = personalSharesPresentPolicy !== null ? now : 0;
      } else {
        clearRecoveryTimer();
        policyRecoveryNeeded = false;
        const ok = raw === true;
        if (ok) {
          cliControlPolicyEnabled = true;
          cliControlConfirmationFailed = false;
          cliControlConfirmedAt = now;
        } else {
          cliControlPolicyEnabled = false;
          cliControlConfirmationFailed = false;
          cliControlConfirmedAt = 0;
        }
        if (unsharedEligible) {
          sharedHostPolicy = false;
          sharedHostConfirmationFailed = false;
          sharedHostConfirmedAt = now;
          personalSharesPresentPolicy = false;
          personalSharesConfirmedAt = now;
        } else {
          personalSharesPresentPolicy = null;
          personalSharesConfirmedAt = 0;
        }
      }
      publishCliControlStatusIfChanged(now);
      if (threw && isDaemonCliControlNeedsRecovery()) {
        scheduleRecoveryRetry(startGen, 0, options);
      }
    }
    const checkNow = nowFn();
    return isDaemonCliControlEnabled(checkNow) || isUnsharedHostCliBypassActive(checkNow);
  }
  await refreshDaemonCliControlState(options);
  const checkNow = nowFn();
  return isDaemonCliControlEnabled(checkNow) || isUnsharedHostCliBypassActive(checkNow);
}

/**
 * Strict Option 1 offline owner-refresh gate: live-verifies with PostgreSQL and allows
 * `absent_fallback` ONLY when PostgreSQL confirms either an unshared host (`sharedHost === false`)
 * or CLI control enabled with zero active personal shares (`personalSharesPresent === false`).
 * Shared hosts without explicit `personalSharesPresent === false` fail closed until WS refreshes.
 */
export async function verifyDaemonAbsentOwnerOfflineFallbackAllowed(
  options?: CliControlVerifyOptions,
): Promise<boolean> {
  const nowFn = options?.now ?? Date.now;
  const confirmed = await verifyDaemonCliControlEnabledForExternalTurn(options);
  if (!confirmed) return false;
  const now = nowFn();
  if (isUnsharedHostCliBypassActive(now)) return true;
  return Boolean(
    isDaemonCliControlEnabled(now)
    && personalSharesPresentPolicy === false
    && isTimestampWithinLeaseTtl(personalSharesConfirmedAt, now),
  );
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

function isPureExternalCliTurnSummary(turn: TurnParticipantSummary | undefined): boolean {
  return Boolean(
    turn
    && turn.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
    && !turn.authority
    && turn.pureExternalCli === true,
  );
}

/**
 * Synchronous check: true when no real shared human collaborator turn is active AND
 * either:
 * - a strictly proven pure external-CLI turn (`pureExternalCli === true`) is authorized by
 *   `cli_control_enabled` or an explicitly confirmed unshared host (`sharedHost === false`), OR
 * - a local non-human mixed turn (`hasHumanParticipant === false`, zero real human collaborators)
 *   runs under `cli_control_enabled` or a confirmed unshared host (`sharedHost === false`).
 */
export function isCliControlExternalTurnBypassable(
  turn: TurnParticipantSummary | undefined,
  sessions: ReadonlyArray<{ name: string; state?: string | null }>,
  readTurn: (sessionName: string) => TurnParticipantSummary,
  options?: { now?: number },
): boolean {
  if (!turn || turn.authority) return false;
  if (hasActiveSharedParticipantTurnInSessions(sessions, readTurn)) return false;
  const now = options?.now ?? Date.now();
  if (isPureExternalCliTurnSummary(turn) || turn.hasHumanParticipant === false) {
    return isDaemonCliControlEnabled(now) || isUnsharedHostCliBypassActive(now);
  }
  return false;
}

/**
 * Authoritative async check before elevating any sensitive external-CLI MCP / hook action.
 * Re-reads live turn and active sessions AFTER async confirmation so mid-flight conflicts
 * or revocations always fail closed.
 */
export async function verifyCliControlExternalTurnBypassable(
  resolveTurn: TurnParticipantSummary | undefined | (() => TurnParticipantSummary | undefined),
  getSessions: ReadonlyArray<{ name: string; state?: string | null }> | (() => ReadonlyArray<{ name: string; state?: string | null }>),
  readTurn: (sessionName: string) => TurnParticipantSummary,
  options?: CliControlVerifyOptions,
): Promise<boolean> {
  const nowFn = options?.now ?? Date.now;
  const readCurrentTurn = () => (typeof resolveTurn === 'function' ? resolveTurn() : resolveTurn);
  const readCurrentSessions = () => (typeof getSessions === 'function' ? getSessions() : getSessions);
  const initialTurn = readCurrentTurn();
  const initialSessions = readCurrentSessions();
  const initialEligible = Boolean(
    initialTurn
    && !initialTurn.authority
    && (isPureExternalCliTurnSummary(initialTurn) || initialTurn.hasHumanParticipant === false),
  );
  if (
    !initialEligible
    || hasActiveSharedParticipantTurnInSessions(initialSessions, readTurn)
  ) {
    return false;
  }
  const confirmed = await verifyDaemonCliControlEnabledForExternalTurn(options);
  if (!confirmed) return false;
  const latestTurn = readCurrentTurn();
  const latestSessions = readCurrentSessions();
  return isCliControlExternalTurnBypassable(latestTurn, latestSessions, readTurn, { now: nowFn() });
}
