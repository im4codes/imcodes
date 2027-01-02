/**
 * Server-side RPC correlation and config sync persistence for Advisory Council.
 * Kept out of `server/src/ws/bridge.ts` to keep host wiring minimal.
 */

import { randomUUID } from 'node:crypto';
import {
  ADVISORY_COUNCIL_ERRORS,
  ADVISORY_COUNCIL_WIRE_MSG,
  normalizeAdvisoryCouncilConfig,
  type AdoptableSubSessionDto,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
  type AdvisoryCouncilVoteVisibility,
  type AdvisoryDriftAlertPayload,
  type AdvisoryDriftWatchdogMode,
} from '../../../shared/advisory-council.js';
import { normalizeDriftAlertPayload } from '../../../shared/advisory-council-drift.js';
import type { Database } from '../db/client.js';

export type AdvisoryCouncilRpcAction =
  | 'apply'
  | 'remove_slot'
  | 'adopt_subsession'
  | 'detach_slot'
  | 'list_adoptable'
  | 'update_identities'
  | 'get_identities';

/** Single canonical RPC parameter contract shared between REST routes and WsBridge. */
export interface AdvisoryCouncilRpcParams {
  sessionName: string;
  action: AdvisoryCouncilRpcAction;
  templateId?: string | null;
  slots?: AdvisoryCouncilSlotConfig[];
  slotId?: string;
  subSessionName?: string;
  roleLabel?: string;
  roleGuidance?: string;
  sharedIdentity?: string;
  defaultVisibility?: AdvisoryCouncilVoteVisibility;
  timeoutSec?: number;
  driftWatchdogMode?: AdvisoryDriftWatchdogMode;
}

export interface AdvisoryCouncilRpcOutcome {
  ok: boolean;
  config?: AdvisoryCouncilConfig;
  slotIdentities?: Record<string, import('../../../shared/advisory-council.js').AdvisoryCouncilSlotIdentitySnapshot>;
  alert?: AdvisoryDriftAlertPayload;
  adoptableSubSessions?: AdoptableSubSessionDto[];
  adoptedSessionName?: string;
  detachedSessionName?: string;
  reusedSlots?: string[];
  createdSlots?: string[];
  removedSlots?: string[];
  rosterSynced?: boolean;
  error?: string;
  message?: string;
}

interface PendingRpc {
  serverId: string;
  sessionName: string;
  action: AdvisoryCouncilRpcAction | 'drift_ack';
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: AdvisoryCouncilRpcOutcome) => void;
}

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const pendingRpcs = new Map<string, PendingRpc>();

export function forwardAdvisoryCouncilRpc(
  serverId: string,
  sendToDaemon: (payload: string) => boolean,
  params: AdvisoryCouncilRpcParams,
  timeoutMs?: number,
): Promise<AdvisoryCouncilRpcOutcome> {
  return registerPendingAdvisoryCouncilRpc({
    serverId,
    sendToDaemon,
    ...params,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

export function registerPendingAdvisoryCouncilRpc(params: {
  serverId: string;
  sessionName: string;
  sendToDaemon: (payload: string) => boolean;
  action: AdvisoryCouncilRpcAction;
  templateId?: string | null;
  slots?: AdvisoryCouncilSlotConfig[];
  slotId?: string;
  subSessionName?: string;
  roleLabel?: string;
  roleGuidance?: string;
  sharedIdentity?: string;
  defaultVisibility?: AdvisoryCouncilVoteVisibility;
  timeoutSec?: number;
  driftWatchdogMode?: AdvisoryDriftWatchdogMode;
  timeoutMs?: number;
}): Promise<AdvisoryCouncilRpcOutcome> {
  const requestId = `acr_${randomUUID()}`;
  const frame = {
    type: ADVISORY_COUNCIL_WIRE_MSG.APPLY_REQUEST,
    requestId,
    sessionName: params.sessionName,
    action: params.action,
    ...(params.templateId !== undefined ? { templateId: params.templateId } : {}),
    ...(params.slots !== undefined ? { slots: params.slots } : {}),
    ...(params.slotId !== undefined ? { slotId: params.slotId } : {}),
    ...(params.subSessionName !== undefined ? { subSessionName: params.subSessionName } : {}),
    ...(params.roleLabel !== undefined ? { roleLabel: params.roleLabel } : {}),
    ...(params.roleGuidance !== undefined ? { roleGuidance: params.roleGuidance } : {}),
    ...(params.sharedIdentity !== undefined ? { sharedIdentity: params.sharedIdentity } : {}),
    ...(params.defaultVisibility !== undefined ? { defaultVisibility: params.defaultVisibility } : {}),
    ...(params.timeoutSec !== undefined ? { timeoutSec: params.timeoutSec } : {}),
    ...(params.driftWatchdogMode !== undefined ? { driftWatchdogMode: params.driftWatchdogMode } : {}),
  };

  return new Promise<AdvisoryCouncilRpcOutcome>((resolve) => {
    const timer = setTimeout(() => {
      pendingRpcs.delete(requestId);
      resolve({
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.TIMEOUT,
        message: 'Timed out waiting for daemon Advisory Council response',
      });
    }, params.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
    timer.unref?.();

    pendingRpcs.set(requestId, {
      serverId: params.serverId,
      sessionName: params.sessionName,
      action: params.action,
      timer,
      resolve,
    });

    const sent = params.sendToDaemon(JSON.stringify(frame));
    if (!sent) {
      clearTimeout(timer);
      pendingRpcs.delete(requestId);
      resolve({
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.DAEMON_OFFLINE,
        message: 'Target daemon is offline',
      });
    }
  });
}

export function registerPendingAdvisoryCouncilDriftAckRpc(params: {
  serverId: string;
  sessionName: string;
  alertId: string;
  sendToDaemon: (payload: string) => boolean;
  timeoutMs?: number;
}): Promise<AdvisoryCouncilRpcOutcome> {
  const requestId = `acr_ack_${randomUUID()}`;
  const frame = {
    type: ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ACK_REQUEST,
    requestId,
    sessionName: params.sessionName,
    alertId: params.alertId,
  };

  return new Promise<AdvisoryCouncilRpcOutcome>((resolve) => {
    const timer = setTimeout(() => {
      pendingRpcs.delete(requestId);
      resolve({
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.TIMEOUT,
        message: 'Timed out waiting for daemon drift alert ack response',
      });
    }, params.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
    timer.unref?.();

    pendingRpcs.set(requestId, {
      serverId: params.serverId,
      sessionName: params.sessionName,
      action: 'drift_ack',
      timer,
      resolve,
    });

    const sent = params.sendToDaemon(JSON.stringify(frame));
    if (!sent) {
      clearTimeout(timer);
      pendingRpcs.delete(requestId);
      resolve({
        ok: false,
        error: ADVISORY_COUNCIL_ERRORS.DAEMON_OFFLINE,
        message: 'Target daemon is offline',
      });
    }
  });
}

export interface PersistAdvisoryCouncilResult {
  ok: boolean;
  stale?: boolean;
  cleanedCount?: number;
  error?: string;
}

export interface AdvisoryCouncilRpcDeps {
  onQuickCollabAgentsCleaned?: (
    db: Database,
    params: { userId: string; hostServerId: string; hostSessionKey: string; deletedCount: number },
  ) => Promise<void>;
}

let customRpcDeps: AdvisoryCouncilRpcDeps | null = null;

export function setAdvisoryCouncilRpcDepsForTests(deps: AdvisoryCouncilRpcDeps | null): void {
  customRpcDeps = deps;
}

async function defaultOnQuickCollabAgentsCleaned(
  db: Database,
  params: { userId: string; hostServerId: string; hostSessionKey: string; deletedCount: number },
): Promise<void> {
  if (params.deletedCount <= 0) return;
  const { broadcastQuickCollabAgentsUpdated } = await import('../routes/quick-collab.js');
  await broadcastQuickCollabAgentsUpdated(
    db,
    params.userId,
    params.hostServerId,
    params.hostSessionKey,
  ).catch(() => 0);
}

async function deleteStaleQuickCollabRows(
  executor: Pick<Database, 'query'>,
  serverId: string,
  sessionName: string,
  slotSessionNames: readonly string[],
): Promise<Array<{ id: string; user_id: string }>> {
  if (slotSessionNames.length === 0) return [];
  const placeholders = slotSessionNames.map((_, idx) => `$${idx + 3}`).join(', ');
  return executor.query<{ id: string; user_id: string }>(
    `DELETE FROM quick_collab_agents
      WHERE user_id = (SELECT user_id FROM servers WHERE id = $1 LIMIT 1)
        AND host_server_id = $1
        AND host_session_key = $2
        AND target_server_id = $1
        AND target_session_key IN (${placeholders})
      RETURNING id, user_id`,
    [serverId, sessionName, ...slotSessionNames],
  );
}

export async function persistAdvisoryCouncilConfigOnServer(
  db: Database,
  serverId: string,
  sessionName: string,
  config: AdvisoryCouncilConfig,
): Promise<PersistAdvisoryCouncilResult> {
  const serialized = JSON.stringify(config);
  const slotSessionNames = [...new Set(
    config.slots
      .map((s) => (typeof s.sessionName === 'string' ? s.sessionName.trim() : ''))
      .filter(Boolean),
  )];

  const runInExecutor = async (tx: Database): Promise<{
    result: PersistAdvisoryCouncilResult;
    deletedRows: Array<{ id: string; user_id: string }>;
  }> => {
    const updated = await tx.queryOne<{ name: string }>(
      `UPDATE sessions
          SET advisory_council_json = $3::text,
              transport_config = jsonb_set(COALESCE(transport_config, '{}'::jsonb), '{advisoryCouncil}', $4::jsonb, true)
        WHERE server_id = $1
          AND name = $2
          AND COALESCE((transport_config->'advisoryCouncil'->>'updatedAt')::bigint, 0) <= $5
        RETURNING name`,
      [serverId, sessionName, serialized, serialized, Math.max(0, Math.floor(config.updatedAt))],
    );
    if (!updated) {
      // Distinguish missing session row from a newer already-persisted snapshot.
      const exists = await tx.queryOne<{ name: string }>(
        `SELECT name FROM sessions WHERE server_id = $1 AND name = $2 LIMIT 1`,
        [serverId, sessionName],
      );
      if (!exists) {
        return {
          result: { ok: false, error: 'Main session row not found for Advisory Council persistence' },
          deletedRows: [],
        };
      }
      return { result: { ok: true, stale: true, cleanedCount: 0 }, deletedRows: [] };
    }

    // Atomically remove stale quick_collab_agents rows for all council members so MCP
    // adopts, CONFIG_SYNC replays, and REST applies never leave @all ghosts behind.
    const deletedRows = await deleteStaleQuickCollabRows(tx, serverId, sessionName, slotSessionNames);
    return {
      result: { ok: true, cleanedCount: deletedRows.length },
      deletedRows,
    };
  };

  const { result, deletedRows } = typeof db.transaction === 'function'
    ? await db.transaction((tx) => runInExecutor(tx))
    : await runInExecutor(db);

  if (deletedRows.length > 0) {
    const userId = deletedRows[0]!.user_id;
    const notify = customRpcDeps?.onQuickCollabAgentsCleaned ?? defaultOnQuickCollabAgentsCleaned;
    await notify(db, {
      userId,
      hostServerId: serverId,
      hostSessionKey: sessionName,
      deletedCount: deletedRows.length,
    });
  }
  return result;
}

export async function handleAdvisoryCouncilWsMessage(
  db: Database,
  serverId: string,
  msg: Record<string, unknown>,
  broadcast?: (frame: Record<string, unknown>) => void,
): Promise<boolean> {
  if (msg.type === ADVISORY_COUNCIL_WIRE_MSG.APPLY_RESULT) {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
    const pending = requestId ? pendingRpcs.get(requestId) : undefined;
    if (!pending || pending.serverId !== serverId) return true;
    clearTimeout(pending.timer);
    pendingRpcs.delete(requestId);

    const rawResult = (msg.result && typeof msg.result === 'object')
      ? (msg.result as AdvisoryCouncilRpcOutcome)
      : { ok: false, error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR, message: 'Malformed daemon reply' };
    // `get_identities` is strictly read-only: never persist or broadcast config on its reply.
    if (pending.action === 'get_identities') {
      pending.resolve({
        ok: rawResult.ok,
        ...(rawResult.slotIdentities ? { slotIdentities: rawResult.slotIdentities } : {}),
        ...(rawResult.error ? { error: rawResult.error } : {}),
        ...(rawResult.message ? { message: rawResult.message } : {}),
      });
      return true;
    }
    if (rawResult.config) {
      const normalized = normalizeAdvisoryCouncilConfig(rawResult.config);
      if (normalized) {
        let persistRes: PersistAdvisoryCouncilResult;
        try {
          persistRes = await persistAdvisoryCouncilConfigOnServer(db, serverId, pending.sessionName, normalized);
        } catch (err) {
          pending.resolve({
            ok: false,
            error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
            message: err instanceof Error ? err.message : 'Failed to persist Advisory Council config',
          });
          return true;
        }
        if (!persistRes.ok) {
          pending.resolve({
            ok: false,
            error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR,
            message: persistRes.error ?? 'Failed to persist Advisory Council config',
          });
          return true;
        }
        if (!persistRes.stale) {
          broadcast?.({
            type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_UPDATED,
            serverId,
            sessionName: pending.sessionName,
            config: normalized,
          });
        }
        pending.resolve({ ...rawResult, config: normalized });
        return true;
      }
    }
    pending.resolve(rawResult);
    return true;
  }

  if (msg.type === ADVISORY_COUNCIL_WIRE_MSG.CONFIG_SYNC) {
    const sessionName = typeof msg.sessionName === 'string' ? msg.sessionName.trim() : '';
    const normalized = normalizeAdvisoryCouncilConfig(msg.config);
    if (sessionName && normalized) {
      try {
        const persistRes = await persistAdvisoryCouncilConfigOnServer(db, serverId, sessionName, normalized);
        if (persistRes.ok && !persistRes.stale) {
          broadcast?.({
            type: ADVISORY_COUNCIL_WIRE_MSG.CONFIG_UPDATED,
            serverId,
            sessionName,
            config: normalized,
          });
        }
      } catch {
        // Leave server state untouched and do not broadcast unpersisted config.
      }
    }
    return true;
  }

  if (msg.type === ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ACK_RESULT) {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
    const pending = requestId ? pendingRpcs.get(requestId) : undefined;
    if (!pending || pending.serverId !== serverId) return true;
    clearTimeout(pending.timer);
    pendingRpcs.delete(requestId);

    const rawResult = (msg.result && typeof msg.result === 'object')
      ? (msg.result as AdvisoryCouncilRpcOutcome)
      : { ok: false, error: ADVISORY_COUNCIL_ERRORS.INTERNAL_ERROR, message: 'Malformed daemon ack reply' };
    const alert = rawResult.alert ? normalizeDriftAlertPayload(rawResult.alert) : null;
    if (rawResult.ok && alert) {
      broadcast?.({
        type: ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ALERT_UPDATED,
        serverId,
        sessionName: pending.sessionName,
        alert,
      });
      pending.resolve({ ok: true, alert });
      return true;
    }
    pending.resolve(rawResult);
    return true;
  }

  if (msg.type === ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ALERT_UPDATED) {
    const sessionName = typeof msg.sessionName === 'string' ? msg.sessionName.trim() : '';
    const alert = normalizeDriftAlertPayload(msg.alert);
    if (sessionName && alert) {
      broadcast?.({
        type: ADVISORY_COUNCIL_WIRE_MSG.DRIFT_ALERT_UPDATED,
        serverId,
        sessionName,
        alert,
      });
    }
    return true;
  }

  return false;
}

export function __clearPendingAdvisoryCouncilRpcsForTests(): void {
  for (const pending of pendingRpcs.values()) {
    clearTimeout(pending.timer);
  }
  pendingRpcs.clear();
}
