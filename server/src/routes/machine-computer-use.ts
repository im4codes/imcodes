import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { resolveAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import {
  COMPUTER_USE_HTTP_REASON,
  COMPUTER_USE_MAX_ARGUMENT_BYTES,
  COMPUTER_USE_MIN_TIMEOUT_MS,
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  COMPUTER_USE_UNLOCK_SCREEN_TOOL,
  DEFAULT_UI_TREE_BLOCKLIST_APPS,
  UI_TREE_BLOCKLIST_ACTION_LIST,
  applyUiTreeBlocklistMutation,
  computerUseMaxTimeoutMs,
  encodeComputerUseHttpEnvelope,
  isUiTreeBatchPreflightCandidate,
  parseStoredUiTreeBlocklistPref,
  parseUnlockScreenResult,
  serializeUiTreeBlocklistPref,
  utf8ByteLength,
  validateComputerUseFrame,
  validateComputerUseResultFrame,
  type ComputerUseResult,
  type UiTreeBlocklistAction,
} from '../../../shared/computer-use.js';
import { isSessionResourceOwnerIdentity } from '../../../shared/session-resource-lifecycle.js';
import { getUserPref, setUserPref } from '../db/queries.js';
import {
  allocateUiTreeBlocklistRevision,
  broadcastUserPrefChangedToBrowsers,
  readUiTreeBlocklistSnapshot,
  withOwnerUiTreeBlocklistLock,
  withOwnerUiTreeBlocklistTransaction,
} from '../util/supervision-defaults-sync.js';
import { CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY } from '../../../shared/controlled-node-auto-unlock.js';
import { validateControlledNodeCapabilities } from '../../../shared/controlled-node-capabilities.js';
import { DAEMON_MSG } from '../../../shared/daemon-events.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../../shared/shared-machine-authority.js';
import { admitMachineAction } from '../share/shared-machine-authority.js';
import { describeActionPayload, gateMachineAction } from '../security/machine-action-gate.js';
import {
  stageMachineExecAuditIntent,
  type MachineExecAuditHandle,
} from '../security/machine-exec-audit.js';
import { logAudit } from '../security/audit.js';
import { isHostCliControlAutoUnlockEnabled } from '../share/host-cli-control.js';
import { notifyMcpAutoUnlock } from '../services/remote-desktop-auto-unlock-notification.js';
import {
  MACHINE_ACTION_RATE_LIMIT,
  MACHINE_DENIAL_REASON,
  machineActionForComputerUseTool,
  machineActionRequiresExecute,
} from '../../../shared/machine-access-policy.js';
import { resolveMachineTargetServerId } from '../share/machine-access.js';
import {
  applyUiTreeBlocklistPreflight,
  computerUsePre as pre,
  computerUseRelayDeadlineMs,
  dispatchComputerUseToTarget,
  isPlainObjectRecord as isPlainRecord,
  outcomeFor,
  recordActionDenialSafe,
  settleExecAuditResultSafe,
  type ComputerUseDispatchContext,
  type ComputerUseDispatcher,
} from '../services/computer-use-dispatch.js';

export type { ComputerUseDispatchContext, ComputerUseDispatcher };
export { computerUseRelayDeadlineMs };

const ALLOWED_BODY_KEYS = new Set(['tool', 'arguments', 'timeoutMs', 'resourceOwner']);

export function createMachineComputerUseRoutes(dispatcher?: ComputerUseDispatcher) {
  const routes = new Hono<{ Bindings: Env; Variables: { userId?: string; authServerId?: string } }>();

  routes.get('/ui-tree-blocklist', async (c) => {
    const auth = await resolveAuth(c);
    if (!auth) return c.json({ error: COMPUTER_USE_HTTP_REASON.SCOPED_AUTH }, 401);
    if (auth.nodeRole === NODE_ROLE.CONTROLLED) return c.json({ error: COMPUTER_USE_HTTP_REASON.SCOPED_AUTH }, 403);
    const { apps, revision } = await readUiTreeBlocklistSnapshot(c.env.DB, auth.userId);
    return c.json({
      ok: true,
      apps,
      defaults: [...DEFAULT_UI_TREE_BLOCKLIST_APPS],
      ...(revision !== undefined ? { revision } : {}),
    });
  });

  routes.put('/ui-tree-blocklist', async (c) => {
    const auth = await resolveAuth(c);
    if (!auth) return c.json({ error: COMPUTER_USE_HTTP_REASON.SCOPED_AUTH }, 401);
    if (auth.nodeRole === NODE_ROLE.CONTROLLED) return c.json({ error: COMPUTER_USE_HTTP_REASON.SCOPED_AUTH }, 403);
    if (auth.serverId) {
      c.set('userId', auth.userId);
      c.set('authServerId', auth.serverId);
      const caller = await resolveDaemonCallerAuthority(c, { denyParticipant: true });
      if (!caller.ok) return daemonScopeFailure(c, caller);
    }
    const body = (await c.req.json().catch(() => null)) as unknown;
    if (!isPlainRecord(body)) {
      return c.json({ error: COMPUTER_USE_HTTP_REASON.INVALID_REQUEST, message: 'request body must be a JSON object' }, 400);
    }
    for (const key of Object.keys(body)) {
      if (key !== 'action' && key !== 'apps') {
        return c.json({ error: COMPUTER_USE_HTTP_REASON.INVALID_REQUEST, message: `unknown argument: ${key}` }, 400);
      }
    }
    const action = body.action;
    if (typeof action !== 'string' || !(UI_TREE_BLOCKLIST_ACTION_LIST as readonly string[]).includes(action)) {
      return c.json({
        error: COMPUTER_USE_HTTP_REASON.INVALID_REQUEST,
        message: `action must be one of ${UI_TREE_BLOCKLIST_ACTION_LIST.join(', ')}`,
      }, 400);
    }
    const mutationApps = body.apps;
    if (mutationApps !== undefined && !Array.isArray(mutationApps)) {
      return c.json({ error: COMPUTER_USE_HTTP_REASON.INVALID_REQUEST, message: 'apps must be an array of app names' }, 400);
    }
    const applyWithDb = async (tx: Database) => {
      const raw = await getUserPref(tx, auth.userId, COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY);
      const current = parseStoredUiTreeBlocklistPref(raw);
      const mutated = applyUiTreeBlocklistMutation(current, {
        action: action as UiTreeBlocklistAction,
        ...(mutationApps !== undefined ? { apps: mutationApps as readonly string[] } : {}),
      });
      if (!mutated.ok) return mutated;
      const serialized = JSON.stringify(serializeUiTreeBlocklistPref(mutated.apps));
      await setUserPref(tx, auth.userId, COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY, serialized);
      const revision = await allocateUiTreeBlocklistRevision(tx, auth.userId);
      return { ...mutated, revision };
    };
    const outcome = await withOwnerUiTreeBlocklistLock(auth.userId, async () => {
      const result = await withOwnerUiTreeBlocklistTransaction(c.env.DB, auth.userId, applyWithDb);
      if (!result.ok) return result;
      const persistedPayload = serializeUiTreeBlocklistPref(result.apps);
      broadcastUserPrefChangedToBrowsers(
        auth.userId,
        COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
        persistedPayload,
        result.revision,
      );
      return result;
    });
    if (!outcome.ok) {
      return c.json({ error: COMPUTER_USE_HTTP_REASON.INVALID_REQUEST, message: outcome.error }, 400);
    }
    if (typeof daemonPodRebalancer.publishSupervisionDefaultsPush === 'function') {
      await daemonPodRebalancer.publishSupervisionDefaultsPush(c.env.DB, {
        userId: auth.userId,
        serverIds: [],
        broadcastUiTreeBlocklistPref: true,
      }).catch(() => false);
    }
    return c.json({
      ok: true,
      apps: outcome.apps,
      added: outcome.added,
      removed: outcome.removed,
      defaults: [...DEFAULT_UI_TREE_BLOCKLIST_APPS],
      revision: outcome.revision,
    });
  });

  routes.post('/', async (c) => {
    const auth = await resolveAuth(c);
    if (!auth) return c.json(pre(COMPUTER_USE_HTTP_REASON.SCOPED_AUTH), 401);
    const sourceServerId = auth.serverId;
    if (auth.nodeRole !== NODE_ROLE.FULL || !sourceServerId) return c.json(pre(COMPUTER_USE_HTTP_REASON.SCOPED_AUTH), 403);

    const targetReference = c.req.query('serverId');
    if (!targetReference) return c.json(pre(COMPUTER_USE_HTTP_REASON.INVALID_REQUEST), 400);
    const targetId = await resolveMachineTargetServerId(c.env.DB, targetReference);
    if (!targetId) return c.json(pre(COMPUTER_USE_HTTP_REASON.TARGET_FORBIDDEN), 403);
    if (targetId === sourceServerId) return c.json(pre(COMPUTER_USE_HTTP_REASON.SCOPED_AUTH), 403);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body) {
      for (const key of Object.keys(body)) {
        if (!ALLOWED_BODY_KEYS.has(key)) return c.json(pre(COMPUTER_USE_HTTP_REASON.INVALID_REQUEST), 400);
      }
    }

    const correlationId = randomBytes(16).toString('hex');
    const v = validateComputerUseFrame({ type: DAEMON_COMMAND_TYPES.COMPUTER_USE, ...(body ?? {}), correlationId });
    const rawTool = body?.tool;
    const rawArgs = isPlainRecord(body?.arguments) ? body.arguments : undefined;
    const rawTimeoutMs = body?.timeoutMs;
    const rawResourceOwner = body?.resourceOwner;
    const preflightBatchCandidate = !v.ok
      && rawTool === 'action_batch'
      && rawArgs !== undefined
      && Array.isArray(rawArgs.steps)
      && utf8ByteLength(JSON.stringify(rawArgs)) <= COMPUTER_USE_MAX_ARGUMENT_BYTES
      && (rawTimeoutMs === undefined || (
        typeof rawTimeoutMs === 'number'
        && Number.isInteger(rawTimeoutMs)
        && rawTimeoutMs >= COMPUTER_USE_MIN_TIMEOUT_MS
        && rawTimeoutMs <= computerUseMaxTimeoutMs('action_batch')
      ))
      && (rawResourceOwner === undefined || isSessionResourceOwnerIdentity(rawResourceOwner))
      && isUiTreeBatchPreflightCandidate(rawTool, rawArgs);
    if (!v.ok && !preflightBatchCandidate) {
      return c.json(pre(COMPUTER_USE_HTTP_REASON.INVALID_REQUEST), 400);
    }

    const effectiveTool = v.ok ? v.value.tool : 'action_batch';
    const effectiveArgs = v.ok ? v.value.arguments : rawArgs;
    const now = Date.now();
    const isUnlockScreen = effectiveTool === COMPUTER_USE_UNLOCK_SCREEN_TOOL;
    const payloadSummary = describeActionPayload(
      JSON.stringify({ tool: effectiveTool, arguments: effectiveArgs ?? null }),
    );
    // The verb decides: reading the screen is VIEW; a shell, a click, a keystroke, a navigation is EXECUTE-class
    // (shared/machine-access-policy.ts). What is typed or run is never logged: a hash and a length.
    const action = machineActionForComputerUseTool(effectiveTool);
    const admissionInput = {
      token: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
      signingKey: c.env.JWT_SIGNING_KEY,
      authenticatedSourceServerId: sourceServerId,
      sourceOwnerUserId: auth.userId,
      targetServerId: targetId,
      action,
      now,
    };
    const gate = await gateMachineAction(c.env.DB, {
      ...admissionInput,
      payload: payloadSummary,
    });
    if (!gate.ok) {
      if (gate.status === 429) c.header('Retry-After', String(MACHINE_ACTION_RATE_LIMIT.WINDOW_MS / 1000));
      if (gate.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED) {
        c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      }
      return c.json(
        pre(gate.wireReason === 'exec_disabled' ? COMPUTER_USE_HTTP_REASON.EXEC_DISABLED
          : gate.wireReason === 'target_unavailable' ? COMPUTER_USE_HTTP_REASON.TARGET_UNAVAILABLE
            : gate.wireReason === 'scoped_auth' ? COMPUTER_USE_HTTP_REASON.SCOPED_AUTH
              : COMPUTER_USE_HTTP_REASON.TARGET_FORBIDDEN),
        gate.status,
      );
    }
    const operational = gate.admission;
    const isTargetAutoUnlockReady = (target: {
      auto_unlock_configured?: boolean | null;
      controlled_capabilities?: unknown;
    } | null | undefined): boolean => {
      if (!target || target.auto_unlock_configured !== true) return false;
      const caps = validateControlledNodeCapabilities(target.controlled_capabilities);
      return caps.ok && caps.value.includes(CONTROLLED_NODE_AUTO_UNLOCK_CAPABILITY);
    };
    const denyUnlockScreen = async (
      reasonDetail: string,
      postAuthorize = false,
      handle?: MachineExecAuditHandle,
    ) => {
      if (postAuthorize) {
        settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
          outcome: 'not_dispatched',
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          now: Date.now(),
        }, handle);
      }
      await recordActionDenialSafe(c.env.DB, {
        correlationId: postAuthorize ? randomBytes(16).toString('hex') : correlationId,
        userId: auth.userId,
        sourceServerId,
        targetServerId: targetId,
        action,
        reason: MACHINE_DENIAL_REASON.EXECUTE_NOT_GRANTED,
        ...payloadSummary,
        ...(operational.delegatedActorUserId ? { delegatedActorUserId: operational.delegatedActorUserId } : {}),
        accessSource: operational.target.access_source,
        now: Date.now(),
      });
      const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
      logAudit({
        userId: auth.userId,
        action: 'machine.mcp_auto_unlock_denied',
        ip,
        details: { sourceServerId, targetServerId: targetId, reason: reasonDetail },
      }, c.env.DB).catch(() => {});
      return c.json(pre(COMPUTER_USE_HTTP_REASON.TARGET_FORBIDDEN), 403);
    };
    if (isUnlockScreen) {
      if (operational.delegatedActorUserId) {
        return denyUnlockScreen('participant_turn_forbidden');
      }
      const hostAutoUnlockEnabled = await isHostCliControlAutoUnlockEnabled(c.env.DB, sourceServerId);
      if (!hostAutoUnlockEnabled) {
        return denyUnlockScreen('host_auto_unlock_disabled');
      }
      if (!isTargetAutoUnlockReady(operational.target)) {
        return denyUnlockScreen('target_auto_unlock_not_configured');
      }
    }
    const blocklistOwnerUserId = operational.target.user_id ?? auth.userId;
    const preflight = await applyUiTreeBlocklistPreflight(c.env.DB, {
      blocklistOwnerUserId,
      controlledCapabilities: operational.target.controlled_capabilities,
      effectiveTool,
      effectiveArgs,
      correlationId,
      isUnlockScreen,
      validatedFrame: v.ok ? v.value : null,
    });
    if (preflight.blocked) {
      return c.json(preflight.envelope);
    }
    if (preflight.invalid) {
      return c.json(pre(COMPUTER_USE_HTTP_REASON.INVALID_REQUEST), 400);
    }
    const outboundFrame = preflight.outboundFrame;

    const requiresExecuteAudit = machineActionRequiresExecute(action);
    let auditHandle: MachineExecAuditHandle | undefined;
    if (requiresExecuteAudit) {
      // Stage intent in memory (zero synchronous PG writes); settled into a single
      // coalesced row for async batch insert on every exit, error, or completion path.
      auditHandle = stageMachineExecAuditIntent(c.env.DB, {
        correlationId,
        userId: auth.userId,
        sourceServerId,
        targetServerId: targetId,
        ...payloadSummary,
        shell: action,
        now,
        action,
        ...(operational.delegatedActorUserId ? { delegatedActorUserId: operational.delegatedActorUserId } : {}),
        accessSource: operational.target.access_source,
      });
      // For sensitive unlock_screen actions, keep the authoritative pre-dispatch recheck
      // (non-unlock actions have zero async gap between gateMachineAction and dispatch).
      if (isUnlockScreen) {
        let recheck: Awaited<ReturnType<typeof admitMachineAction>>;
        let recheckHostAllowed: boolean;
        let freshTarget: {
          auto_unlock_configured: boolean | null;
          controlled_capabilities: unknown;
        } | null;
        try {
          recheck = await admitMachineAction(c.env.DB, { ...admissionInput, now: Date.now() });
          if (!recheck.ok) {
            settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
              outcome: 'not_dispatched',
              exitCode: null,
              timedOut: false,
              durationMs: 0,
              now: Date.now(),
            }, auditHandle);
            await recordActionDenialSafe(c.env.DB, {
              correlationId: randomBytes(16).toString('hex'),
              userId: auth.userId,
              sourceServerId,
              targetServerId: targetId,
              action,
              reason: recheck.reason,
              ...payloadSummary,
              ...(operational.delegatedActorUserId ? { delegatedActorUserId: operational.delegatedActorUserId } : {}),
              accessSource: operational.target.access_source,
              now: Date.now(),
            });
            const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
            logAudit({
              userId: auth.userId,
              action: 'machine.mcp_auto_unlock_denied',
              ip,
              details: { sourceServerId, targetServerId: targetId, reason: recheck.reason },
            }, c.env.DB).catch(() => {});
            if (recheck.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED) {
              c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
            }
            return c.json(pre(recheck.reason === MACHINE_DENIAL_REASON.EXEC_DISABLED
              ? COMPUTER_USE_HTTP_REASON.EXEC_DISABLED
              : recheck.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED
                ? COMPUTER_USE_HTTP_REASON.SCOPED_AUTH
                : COMPUTER_USE_HTTP_REASON.TARGET_FORBIDDEN), 403);
          }
          recheckHostAllowed = await isHostCliControlAutoUnlockEnabled(c.env.DB, sourceServerId);
          if (!recheckHostAllowed) {
            return denyUnlockScreen('host_auto_unlock_revoked', true, auditHandle);
          }
          freshTarget = await c.env.DB.queryOne<{
            auto_unlock_configured: boolean | null;
            controlled_capabilities: unknown;
          }>(
            'SELECT auto_unlock_configured, controlled_capabilities FROM servers WHERE id = $1 AND revoked_at IS NULL',
            [targetId],
          );
          if (!isTargetAutoUnlockReady(freshTarget)) {
            return denyUnlockScreen('target_auto_unlock_revoked', true, auditHandle);
          }
        } catch (err) {
          settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
            outcome: 'not_dispatched',
            exitCode: null,
            timedOut: false,
            durationMs: 0,
            now: Date.now(),
          }, auditHandle);
          throw err;
        }
      }
    }

    let dispatch: { online: boolean; result?: ComputerUseResult };
    try {
      const dispatchToTarget = dispatcher ?? ((tId, frame, deadlineMs) => dispatchComputerUseToTarget(
        c.env.DB,
        {
          userId: auth.userId,
          ...(operational.delegatedActorUserId ? { actorUserId: operational.delegatedActorUserId } : {}),
          isDaemon: true,
          sourceServerId,
        },
        tId,
        frame,
        deadlineMs,
      ));
      dispatch = await dispatchToTarget(targetId, outboundFrame, computerUseRelayDeadlineMs(outboundFrame));
    } catch {
      if (requiresExecuteAudit) {
        settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
          outcome: 'dispatched_no_result',
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          now: Date.now(),
        }, auditHandle);
      }
      return c.json(encodeComputerUseHttpEnvelope('dispatched_no_result', undefined, COMPUTER_USE_HTTP_REASON.INVALID_RESULT));
    }

    if (dispatch.result) {
      const normalized = validateComputerUseResultFrame({ type: DAEMON_MSG.COMPUTER_USE_RESULT, ...dispatch.result });
      if (!normalized.ok) {
        if (requiresExecuteAudit) {
          settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
            outcome: 'dispatched_no_result',
            exitCode: null,
            timedOut: false,
            durationMs: 0,
            now: Date.now(),
          }, auditHandle);
        }
        return c.json(encodeComputerUseHttpEnvelope('dispatched_no_result', undefined, COMPUTER_USE_HTTP_REASON.INVALID_RESULT));
      }
    }
    const outcome = outcomeFor(dispatch);
    if (requiresExecuteAudit) {
      const mappedOutcome = outcome === 'completed'
        ? 'completed'
        : outcome === 'tool_error'
          ? (dispatch.result?.timedOut ? 'node_timeout' : 'spawn_error')
          : outcome;
      settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
        outcome: mappedOutcome,
        exitCode: null,
        timedOut: Boolean(dispatch.result?.timedOut),
        durationMs: dispatch.result?.durationMs ?? 0,
        now: Date.now(),
      }, auditHandle);
    }
    if (isUnlockScreen && outcome === 'completed' && dispatch.result) {
      const unlockOutcome = parseUnlockScreenResult(dispatch.result);
      const ip = (c.get('clientIp' as never) as string | undefined) ?? 'unknown';
      if (unlockOutcome?.unlocked === true && !unlockOutcome.alreadyUnlocked) {
        await notifyMcpAutoUnlock(c.env.DB, c.env, {
          targetServerId: targetId,
          sourceServerId,
          userId: auth.userId,
          ...(operational.delegatedActorUserId ? { delegatedActorUserId: operational.delegatedActorUserId } : {}),
        });
        logAudit({
          userId: auth.userId,
          action: 'machine.mcp_auto_unlock',
          ip,
          details: { sourceServerId, targetServerId: targetId, unlocked: true, alreadyUnlocked: false },
        }, c.env.DB).catch(() => {});
      } else if (unlockOutcome?.alreadyUnlocked === true) {
        logAudit({
          userId: auth.userId,
          action: 'machine.mcp_auto_unlock',
          ip,
          details: { sourceServerId, targetServerId: targetId, unlocked: false, alreadyUnlocked: true },
        }, c.env.DB).catch(() => {});
      }
    }
    return c.json(encodeComputerUseHttpEnvelope(
      outcome,
      dispatch.result,
      outcome === 'not_dispatched' ? COMPUTER_USE_HTTP_REASON.TARGET_UNAVAILABLE : undefined,
    ));
  });

  return routes;
}

export const machineComputerUseRoutes = createMachineComputerUseRoutes();
