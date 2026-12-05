import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { loadCredentials } from '../bind/bind-flow.js';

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
 * - Updated only from authoritative server pushes (`DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY`)
 *   or read-only server queries (`GET /api/server/:id/cli-control/daemon`).
 * - Positive state expires cleanly after `CLI_CONTROL_POSITIVE_CACHE_TTL_MS` and is
 *   immediately tightened to `false` on any WS disconnect, failed refresh, or revoked state.
 */
let cliControlEnabled = false;
let cliControlGeneration = 0;
let cliControlConfirmedAt = 0;
let inflightRefresh: { gen: number; promise: Promise<boolean> } | null = null;

export function isDaemonCliControlEnabled(now = Date.now()): boolean {
  if (!cliControlEnabled) return false;
  if (now - cliControlConfirmedAt > CLI_CONTROL_POSITIVE_CACHE_TTL_MS || now < cliControlConfirmedAt - 60_000) {
    cliControlEnabled = false;
    cliControlConfirmedAt = 0;
    return false;
  }
  return true;
}

export function setDaemonCliControlEnabled(enabled: boolean, options?: { now?: number }): void {
  cliControlGeneration += 1;
  inflightRefresh = null;
  if (enabled === true) {
    cliControlEnabled = true;
    cliControlConfirmedAt = options?.now ?? Date.now();
  } else {
    cliControlEnabled = false;
    cliControlConfirmedAt = 0;
  }
}

export function resetDaemonCliControlState(): void {
  cliControlGeneration += 1;
  inflightRefresh = null;
  cliControlEnabled = false;
  cliControlConfirmedAt = 0;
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
    const failClosed = (): false => {
      if (cliControlGeneration === startGen) {
        cliControlEnabled = false;
        cliControlConfirmedAt = 0;
      }
      return false;
    };
    const creds = await (options?.loadCreds ?? loadCredentials)().catch(() => null);
    if (!creds?.serverId || !creds.token || !creds.workerUrl) {
      return failClosed();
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
      if (!res.ok) {
        return failClosed();
      }
      const data = await res.json().catch(() => null) as { ok?: unknown; serverId?: unknown; enabled?: unknown } | null;
      if (cliControlGeneration !== startGen) {
        return isDaemonCliControlEnabled(nowFn());
      }
      if (data?.ok === true && data.serverId === creds.serverId && typeof data.enabled === 'boolean') {
        if (data.enabled) {
          cliControlEnabled = true;
          cliControlConfirmedAt = nowFn();
          return true;
        }
        return failClosed();
      }
      return failClosed();
    } catch {
      return failClosed();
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

export type CliControlVerifyOptions = CliControlRefreshOptions & {
  verifyCliControl?: () => Promise<boolean>;
};

/**
 * Re-verify authoritative server state before allowing a sensitive external-CLI action.
 * Never retains a positive grant when confirmation fails or returns revoked.
 */
export async function verifyDaemonCliControlEnabledForExternalTurn(
  options?: CliControlVerifyOptions,
): Promise<boolean> {
  const nowFn = options?.now ?? Date.now;
  if (!isDaemonCliControlEnabled(nowFn())) {
    return false;
  }
  if (options?.verifyCliControl) {
    const startGen = cliControlGeneration;
    let ok = false;
    try {
      ok = (await options.verifyCliControl()) === true;
    } catch {
      ok = false;
    }
    if (cliControlGeneration === startGen) {
      if (ok) {
        cliControlEnabled = true;
        cliControlConfirmedAt = nowFn();
      } else {
        cliControlEnabled = false;
        cliControlConfirmedAt = 0;
      }
    }
    return ok && isDaemonCliControlEnabled(nowFn());
  }
  return refreshDaemonCliControlState(options);
}

export type TurnParticipantSummary = {
  actorUserId?: string | null;
  authority?: string | null;
  pureExternalCli?: boolean;
} | null;

/**
 * True when any active (non-stopped) managed session currently has a real
 * shared-session human collaborator turn (never counting `IMCODES_EXTERNAL_CLI_SENDER`).
 */
export function hasActiveSharedParticipantTurnInSessions(
  sessions: ReadonlyArray<{ name: string; state?: string | null }>,
  readTurn: (sessionName: string) => TurnParticipantSummary,
): boolean {
  return sessions.some((session) => {
    if (session.state === 'stopped') return false;
    const turn = readTurn(session.name);
    return turn !== null && turn.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER;
  });
}

/**
 * Synchronous check: true only when an un-tokened, non-conflicted pure
 * `IMCODES_EXTERNAL_CLI_SENDER` turn has an active non-expired CLI-control
 * authorization and no real shared participant turn is active.
 */
export function isCliControlExternalTurnBypassable(
  turn: TurnParticipantSummary | undefined,
  sessions: ReadonlyArray<{ name: string; state?: string | null }>,
  readTurn: (sessionName: string) => TurnParticipantSummary,
  options?: { now?: number },
): boolean {
  return Boolean(
    turn
    && turn.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
    && !turn.authority
    && turn.pureExternalCli !== false
    && isDaemonCliControlEnabled(options?.now)
    && !hasActiveSharedParticipantTurnInSessions(sessions, readTurn),
  );
}

/**
 * Authoritative async check before elevating any sensitive external-CLI MCP / hook action.
 */
export async function verifyCliControlExternalTurnBypassable(
  turn: TurnParticipantSummary | undefined,
  sessions: ReadonlyArray<{ name: string; state?: string | null }>,
  readTurn: (sessionName: string) => TurnParticipantSummary,
  options?: CliControlVerifyOptions,
): Promise<boolean> {
  const nowFn = options?.now ?? Date.now;
  if (!isCliControlExternalTurnBypassable(turn, sessions, readTurn, { now: nowFn() })) {
    return false;
  }
  const confirmed = await verifyDaemonCliControlEnabledForExternalTurn(options);
  if (!confirmed) return false;
  return isCliControlExternalTurnBypassable(turn, sessions, readTurn, { now: nowFn() });
}
