import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import type { CliControlRuntimeStatus } from '../../shared/cli-control.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { loadCredentials } from '../bind/bind-flow.js';
import { getActiveServerLink } from './active-server-link.js';

type ServerCredentials = NonNullable<Awaited<ReturnType<typeof loadCredentials>>>;

/**
 * Maximum age of a positive `cliControlEnabled = true` cache entry without fresh
 * authoritative confirmation from the server.
 */
export const CLI_CONTROL_POSITIVE_CACHE_TTL_MS = 15_000;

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
let sharedHostConfirmationFailed = false;
let sharedHostConfirmedAt = 0;
let lastReportedStatus: CliControlRuntimeStatus = 'disabled';
let inflightRefresh: { gen: number; promise: Promise<boolean> } | null = null;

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

export function isDaemonHostShared(): boolean {
  return sharedHostPolicy;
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
    sharedHostConfirmationFailed = false;
    sharedHostConfirmedAt = now;
  } else {
    sharedHostPolicy = true;
    sharedHostConfirmationFailed = false;
    sharedHostConfirmedAt = 0;
  }
  publishCliControlStatusIfChanged(now, true);
}

export function resetDaemonCliControlState(): void {
  cliControlGeneration += 1;
  inflightRefresh = null;
  cliControlPolicyEnabled = false;
  cliControlConfirmationFailed = false;
  cliControlConfirmedAt = 0;
  sharedHostPolicy = true;
  sharedHostConfirmationFailed = false;
  sharedHostConfirmedAt = 0;
  lastReportedStatus = 'disabled';
}

export type CliControlRefreshOptions = {
  loadCreds?: () => Promise<ServerCredentials | null>;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export async function refreshDaemonCliControlState(options?: CliControlRefreshOptions): Promise<boolean> {
  const startGen = cliControlGeneration;
  if (!options && inflightRefresh && inflightRefresh.gen === startGen) {
    return inflightRefresh.promise;
  }
  const nowFn = options?.now ?? Date.now;
  const run = async (): Promise<boolean> => {
    const revokePolicy = (): false => {
      const now = nowFn();
      if (cliControlGeneration === startGen) {
        cliControlPolicyEnabled = false;
        cliControlConfirmationFailed = false;
        cliControlConfirmedAt = 0;
        sharedHostPolicy = true;
        sharedHostConfirmationFailed = false;
        sharedHostConfirmedAt = 0;
        publishCliControlStatusIfChanged(now);
      }
      return false;
    };
    const markUnconfirmed = (): false => {
      const now = nowFn();
      if (cliControlGeneration === startGen) {
        cliControlConfirmationFailed = cliControlPolicyEnabled;
        cliControlConfirmedAt = 0;
        sharedHostConfirmationFailed = !sharedHostPolicy;
        sharedHostConfirmedAt = 0;
        publishCliControlStatusIfChanged(now);
      }
      return false;
    };
    const creds = await (options?.loadCreds ?? loadCredentials)().catch(() => null);
    if (!creds?.serverId || !creds.token || !creds.workerUrl) {
      return markUnconfirmed();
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
        return markUnconfirmed();
      }
      const data = await res.json().catch(() => null) as {
        ok?: unknown;
        serverId?: unknown;
        enabled?: unknown;
        sharedHost?: unknown;
      } | null;
      if (cliControlGeneration !== startGen) {
        return isDaemonCliControlEnabled(nowFn());
      }
      if (data?.ok === true && data.serverId === creds.serverId && typeof data.enabled === 'boolean') {
        const now = nowFn();
        const nextSharedHost = data.sharedHost === false ? false : true;
        if (!nextSharedHost) {
          sharedHostPolicy = false;
          sharedHostConfirmationFailed = false;
          sharedHostConfirmedAt = now;
        } else {
          sharedHostPolicy = true;
          sharedHostConfirmationFailed = false;
          sharedHostConfirmedAt = 0;
        }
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
      return markUnconfirmed();
    } catch {
      return markUnconfirmed();
    }
  };
  const promise = run().finally(() => {
    if (inflightRefresh?.promise === promise) {
      inflightRefresh = null;
    }
  });
  if (!options) {
    inflightRefresh = { gen: startGen, promise };
  }
  return promise;
}

export type CliControlVerifyResult = boolean | { enabled: boolean; sharedHost?: boolean };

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
  const status = getDaemonCliControlRuntimeStatus(nowFn());
  const cliControlEligible = status !== 'disabled' && status !== 'unconfirmed';
  const unsharedEligible = sharedHostPolicy === false && !sharedHostConfirmationFailed;
  if (!cliControlEligible && !unsharedEligible) {
    return false;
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
      } else if (typeof raw === 'object' && raw !== null) {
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
          sharedHostConfirmationFailed = false;
          sharedHostConfirmedAt = now;
        } else {
          sharedHostPolicy = true;
          sharedHostConfirmationFailed = false;
          sharedHostConfirmedAt = 0;
        }
      } else {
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
        }
      }
      publishCliControlStatusIfChanged(now);
    }
    const checkNow = nowFn();
    return isDaemonCliControlEnabled(checkNow) || isUnsharedHostCliBypassActive(checkNow);
  }
  await refreshDaemonCliControlState(options);
  const checkNow = nowFn();
  return isDaemonCliControlEnabled(checkNow) || isUnsharedHostCliBypassActive(checkNow);
}

/**
 * Authoritative check for ordinary external-CLI `/send` delivery to an exact
 * active target session on a confirmed personal non-shared host (`sharedHost === false`).
 * Shared, unknown, or failed-confirmation hosts always fail closed (`false`).
 */
export async function verifyDaemonUnsharedHostForExternalSend(
  options?: CliControlVerifyOptions,
): Promise<boolean> {
  const nowFn = options?.now ?? Date.now;
  if (sharedHostPolicy !== false || sharedHostConfirmationFailed) {
    return false;
  }
  if (!options?.verifyCliControl && isUnsharedHostCliBypassActive(nowFn())) {
    return true;
  }
  await verifyDaemonCliControlEnabledForExternalTurn(options);
  return isUnsharedHostCliBypassActive(nowFn());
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
 * - a local non-human mixed turn (`hasHumanParticipant === false`) runs on a confirmed
 *   unshared host (`sharedHost === false`).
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
  if (isPureExternalCliTurnSummary(turn)) {
    return isDaemonCliControlEnabled(now) || isUnsharedHostCliBypassActive(now);
  }
  return turn.hasHumanParticipant === false && isUnsharedHostCliBypassActive(now);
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
    && (
      isPureExternalCliTurnSummary(initialTurn)
      || (initialTurn.hasHumanParticipant === false && sharedHostPolicy === false && !sharedHostConfirmationFailed)
    ),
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
