import { randomBytes } from 'node:crypto';
import { Hono, type Context } from 'hono';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { requireAuth } from '../security/authorization.js';
import { describeActionPayload, gateMachineAction } from '../security/machine-action-gate.js';
import { recordMachineActionAuthorized, updateMachineExecAuditResult } from '../security/machine-exec-audit.js';
import { resolveControlledMachineOperatorAccess, resolveMachineTargetServerId } from '../share/machine-access.js';
import { resolveMachineOperationalUserWithReason } from '../share/shared-machine-authority.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import {
  KVM_CAPABILITY,
  KVM_ERROR,
  KVM_MSG,
  hasKvmMessageCapability,
  validateKvmAtxPayload,
  validateKvmMsdPayload,
  type KvmAtxRequestMessage,
  type KvmAtxResponseMessage,
  type KvmCapability,
  type KvmMsdRequestMessage,
  type KvmMsdResponseMessage,
  type KvmStateMessage,
} from '../../../shared/kvm.js';
import {
  MACHINE_ACTION,
  MACHINE_DENIAL_REASON,
  MACHINE_INTERACTIVE_SOURCE,
  evaluateMachineAction,
} from '../../../shared/machine-access-policy.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../../shared/shared-machine-authority.js';
import logger from '../util/logger.js';

export interface KvmRouteBridgeAdapter {
  isDaemonConnected(): boolean;
  daemonConnectionGeneration(): number;
  hasDaemonCapability(cap: string): boolean;
  getDaemonControlledCapabilities?(): KvmCapability[];
  getKvmStateSnapshot(): KvmStateMessage | null;
  dispatchKvmRequest(
    message: KvmMsdRequestMessage | KvmAtxRequestMessage,
    expectedGeneration: number,
  ): Promise<KvmMsdResponseMessage | KvmAtxResponseMessage | null>;
}

export interface KvmRoutesDeps {
  getBridge?: (serverId: string) => KvmRouteBridgeAdapter;
}

async function resolveCallerContext(
  c: Context<{ Bindings: Env }>,
  targetServerId: string,
  now: number,
): Promise<
  | { ok: true; userId: string; sourceServerId?: string; isDaemon: boolean; delegatedActorUserId?: string }
  | { ok: false; status: 403; reason: string; authorityInvalidated?: boolean }
> {
  const userId = c.get('userId' as never) as string;
  const nodeRole = c.get('nodeRole' as never) as string | undefined;
  const sourceServerId = c.get('authServerId' as never) as string | undefined;

  if (nodeRole === NODE_ROLE.FULL && typeof sourceServerId === 'string') {
    if (sourceServerId === targetServerId) {
      return { ok: false, status: 403, reason: KVM_ERROR.TARGET_FORBIDDEN };
    }
    const operational = await resolveMachineOperationalUserWithReason(c.env.DB, {
      token: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
      signingKey: c.env.JWT_SIGNING_KEY,
      authenticatedSourceServerId: sourceServerId,
      sourceOwnerUserId: userId,
      now,
    });
    if (!operational.ok) {
      return {
        ok: false,
        status: 403,
        reason: operational.invalidReason,
        ...(operational.invalidReason === 'turn_authority_invalidated' ? { authorityInvalidated: true } : {}),
      };
    }
    return {
      ok: true,
      userId,
      sourceServerId,
      isDaemon: true,
      ...(operational.user.delegatedActorUserId ? { delegatedActorUserId: operational.user.delegatedActorUserId } : {}),
    };
  }

  if (nodeRole !== undefined || sourceServerId !== undefined) {
    return { ok: false, status: 403, reason: KVM_ERROR.TARGET_FORBIDDEN };
  }
  return { ok: true, userId, isDaemon: false };
}

function defaultGetBridge(serverId: string): KvmRouteBridgeAdapter {
  return WsBridge.get(serverId);
}

export function createKvmRoutes(deps: KvmRoutesDeps = {}) {
  const routes = new Hono<{ Bindings: Env }>();
  const getBridge = deps.getBridge ?? defaultGetBridge;

  routes.use('*', requireAuth());

  routes.get('/state', async (c) => {
    const ref = c.req.query('serverId');
    if (!ref) return c.json({ error: KVM_ERROR.INVALID_REQUEST }, 400);
    const targetId = await resolveMachineTargetServerId(c.env.DB, ref);
    if (!targetId) return c.json({ error: KVM_ERROR.TARGET_FORBIDDEN }, 403);

    const now = Date.now();
    const caller = await resolveCallerContext(c, targetId, now);
    if (!caller.ok) {
      if (caller.authorityInvalidated) {
        c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      }
      return c.json({ error: caller.reason }, caller.status);
    }

    const effectiveUserId = caller.delegatedActorUserId ?? caller.userId;
    const access = await resolveControlledMachineOperatorAccess(c.env.DB, effectiveUserId, targetId, now);
    if (!access) return c.json({ error: KVM_ERROR.TARGET_FORBIDDEN }, 403);

    const viewDecision = evaluateMachineAction({
      accessRole: access.access_role,
      accessSource: access.access_source,
      execGranted: access.exec_granted === true,
      execEnabled: access.exec_enabled === true,
      participantTurn: Boolean(caller.delegatedActorUserId),
    }, MACHINE_ACTION.VIEW);
    if (!viewDecision.allowed) {
      return c.json({
        error: viewDecision.reason === MACHINE_DENIAL_REASON.EXEC_DISABLED
          ? KVM_ERROR.EXEC_DISABLED
          : KVM_ERROR.TARGET_FORBIDDEN,
      }, 403);
    }

    const bridge = getBridge(targetId);
    if (!bridge.isDaemonConnected()) {
      daemonPodRebalancer.requestDaemonRebalance(targetId, c.env.DB);
    }
    const state = bridge.getKvmStateSnapshot();
    const capabilities = state?.capabilities
      ?? bridge.getDaemonControlledCapabilities?.()
      ?? [];
    const supported = capabilities.length > 0
      ? capabilities.includes(KVM_CAPABILITY.AIKVM)
      : bridge.hasDaemonCapability(KVM_CAPABILITY.AIKVM);
    return c.json({
      serverId: targetId,
      online: bridge.isDaemonConnected(),
      supported,
      capabilities,
      state,
    });
  });

  const handleControl = async (
    c: Context<{ Bindings: Env }>,
    msgType: typeof KVM_MSG.MSD | typeof KVM_MSG.ATX,
  ) => {
    const ref = c.req.query('serverId');
    if (!ref) return c.json({ ok: false, error: KVM_ERROR.INVALID_REQUEST }, 400);
    const targetId = await resolveMachineTargetServerId(c.env.DB, ref);
    if (!targetId) return c.json({ ok: false, error: KVM_ERROR.TARGET_FORBIDDEN }, 403);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const rawMsg = { ...(body ?? {}), type: msgType };
    const validated = msgType === KVM_MSG.MSD
      ? validateKvmMsdPayload(rawMsg)
      : validateKvmAtxPayload(rawMsg);
    if (!validated.ok) {
      return c.json({ ok: false, error: KVM_ERROR.INVALID_REQUEST, detail: validated.error }, 400);
    }

    const now = Date.now();
    const caller = await resolveCallerContext(c, targetId, now);
    if (!caller.ok) {
      if (caller.authorityInvalidated) {
        c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      }
      return c.json({ ok: false, error: caller.reason }, caller.status);
    }

    const summary = describeActionPayload(JSON.stringify(
      msgType === KVM_MSG.MSD
        ? { type: msgType, action: validated.value.action, hasUrl: Boolean((validated.value as KvmMsdRequestMessage).url) }
        : { type: msgType, action: validated.value.action },
    ));
    const gate = await gateMachineAction(c.env.DB, {
      token: caller.isDaemon ? c.req.header(SHARED_MACHINE_AUTHORITY_HEADER) : undefined,
      signingKey: c.env.JWT_SIGNING_KEY,
      authenticatedSourceServerId: caller.sourceServerId ?? '',
      sourceOwnerUserId: caller.userId,
      targetServerId: targetId,
      action: MACHINE_ACTION.GUI_INPUT,
      now,
      payload: summary,
    });
    if (!gate.ok) {
      if (gate.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED) {
        c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      }
      const errCode = gate.status === 429
        ? KVM_ERROR.RATE_LIMITED
        : gate.wireReason === 'exec_disabled'
          ? KVM_ERROR.EXEC_DISABLED
          : KVM_ERROR.TARGET_FORBIDDEN;
      return c.json({ ok: false, error: errCode }, gate.status);
    }

    const correlationId = randomBytes(16).toString('hex');
    try {
      await recordMachineActionAuthorized(c.env.DB as Database, {
        correlationId,
        userId: caller.userId,
        sourceServerId: caller.sourceServerId ?? MACHINE_INTERACTIVE_SOURCE,
        targetServerId: targetId,
        ...summary,
        shell: MACHINE_ACTION.GUI_INPUT,
        now,
        action: MACHINE_ACTION.GUI_INPUT,
        ...(gate.admission.delegatedActorUserId ? { delegatedActorUserId: gate.admission.delegatedActorUserId } : {}),
        accessSource: gate.admission.target.access_source,
      });
    } catch (err) {
      logger.error({ serverId: targetId, err }, 'Refusing KVM control action — durable audit could not be persisted');
      return c.json({ ok: false, error: KVM_ERROR.KVM_UNAVAILABLE }, 503);
    }

    const bridge = getBridge(targetId);
    if (!bridge.isDaemonConnected()) {
      daemonPodRebalancer.requestDaemonRebalance(targetId, c.env.DB);
      await updateMachineExecAuditResult(c.env.DB, correlationId, {
        outcome: 'not_dispatched',
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        now: Date.now(),
      }).catch(() => {});
      return c.json({ ok: false, error: KVM_ERROR.OFFLINE }, 503);
    }
    const generation = bridge.daemonConnectionGeneration();
    const liveCapabilities = bridge.getKvmStateSnapshot()?.capabilities
      ?? bridge.getDaemonControlledCapabilities?.();
    const requiredSubCap = msgType === KVM_MSG.MSD ? KVM_CAPABILITY.MSD : KVM_CAPABILITY.ATX;
    const capabilityAllowed = liveCapabilities
      ? hasKvmMessageCapability(liveCapabilities, validated.value)
      : (bridge.hasDaemonCapability(KVM_CAPABILITY.AIKVM) && bridge.hasDaemonCapability(requiredSubCap));
    if (!capabilityAllowed) {
      await updateMachineExecAuditResult(c.env.DB, correlationId, {
        outcome: 'not_dispatched',
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        now: Date.now(),
      }).catch(() => {});
      return c.json({ ok: false, error: KVM_ERROR.KVM_UNAVAILABLE }, 503);
    }

    const startedAt = Date.now();
    const reply = await bridge.dispatchKvmRequest(validated.value, generation);
    if (!reply) {
      await updateMachineExecAuditResult(c.env.DB, correlationId, {
        outcome: 'dispatched_no_result',
        exitCode: null,
        timedOut: true,
        durationMs: Date.now() - startedAt,
        now: Date.now(),
      }).catch(() => {});
      return c.json({ ok: false, error: KVM_ERROR.TIMEOUT }, 504);
    }

    await updateMachineExecAuditResult(c.env.DB, correlationId, {
      outcome: reply.ok ? 'completed' : 'spawn_error',
      exitCode: null,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      now: Date.now(),
    }).catch(() => {});

    if (!reply.ok && reply.error === KVM_ERROR.KVM_UNAVAILABLE) {
      return c.json(reply, 503);
    }
    if (!reply.ok && reply.error === KVM_ERROR.RATE_LIMITED) {
      return c.json(reply, 429);
    }
    return c.json(reply);
  };

  routes.post('/msd', (c) => handleControl(c, KVM_MSG.MSD));
  routes.post('/atx', (c) => handleControl(c, KVM_MSG.ATX));

  return routes;
}

export const kvmRoutes = createKvmRoutes();
