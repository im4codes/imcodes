import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { loadCredentials } from '../bind/bind-flow.js';

type ServerCredentials = NonNullable<Awaited<ReturnType<typeof loadCredentials>>>;

/**
 * In-memory daemon mirror of `servers.cli_control_enabled`.
 *
 * Security invariants:
 * - Always starts `false` (fail-closed) and is NEVER writable by daemon local APIs or files.
 * - Updated only from authoritative server pushes (`DAEMON_COMMAND_TYPES.CLI_CONTROL_POLICY`)
 *   or read-only server queries (`GET /api/server/:id/cli-control/daemon`).
 * - Immediately reset to `false` on WS disconnect / reconnect / credential reset.
 */
let cliControlEnabled = false;
let cliControlGeneration = 0;

export function isDaemonCliControlEnabled(): boolean {
  return cliControlEnabled;
}

export function setDaemonCliControlEnabled(enabled: boolean): void {
  cliControlGeneration += 1;
  cliControlEnabled = enabled === true;
}

export function resetDaemonCliControlState(): void {
  cliControlGeneration += 1;
  cliControlEnabled = false;
}

export async function refreshDaemonCliControlState(options?: {
  loadCreds?: () => Promise<ServerCredentials | null>;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const startGen = cliControlGeneration;
  const creds = await (options?.loadCreds ?? loadCredentials)().catch(() => null);
  if (!creds?.serverId || !creds.token || !creds.workerUrl) {
    if (cliControlGeneration === startGen) {
      cliControlEnabled = false;
    }
    return false;
  }
  const doFetch = options?.fetchImpl ?? fetch;
  try {
    const base = creds.workerUrl.replace(/\/+$/, '');
    const res = await doFetch(
      `${base}/api/server/${encodeURIComponent(creds.serverId)}/cli-control/daemon`,
      { headers: daemonServerAuthHeaders({ serverId: creds.serverId, token: creds.token }) },
    );
    if (cliControlGeneration !== startGen) {
      return cliControlEnabled;
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      cliControlEnabled = false;
      return false;
    }
    if (!res.ok) return cliControlEnabled;
    const data = await res.json().catch(() => null) as { ok?: unknown; serverId?: unknown; enabled?: unknown } | null;
    if (cliControlGeneration !== startGen) {
      return cliControlEnabled;
    }
    if (data?.ok === true && data.serverId === creds.serverId && typeof data.enabled === 'boolean') {
      cliControlEnabled = data.enabled;
      return cliControlEnabled;
    }
  } catch {
    // Transient network errors keep the current in-memory state until push or next sync.
  }
  return cliControlEnabled;
}

export type TurnParticipantSummary = { actorUserId?: string | null; authority?: string | null } | null;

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
 * Only pure un-tokened `IMCODES_EXTERNAL_CLI_SENDER` turns may be elevated when
 * `cliControlEnabled === true` AND no real shared participant turn is active.
 */
export function isCliControlExternalTurnBypassable(
  turn: TurnParticipantSummary | undefined,
  sessions: ReadonlyArray<{ name: string; state?: string | null }>,
  readTurn: (sessionName: string) => TurnParticipantSummary,
): boolean {
  return Boolean(
    turn
    && turn.actorUserId === IMCODES_EXTERNAL_CLI_SENDER
    && !turn.authority
    && isDaemonCliControlEnabled()
    && !hasActiveSharedParticipantTurnInSessions(sessions, readTurn),
  );
}
