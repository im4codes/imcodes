import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { resolveAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import { registerPendingComputerUse, cancelPendingComputerUse } from '../ws/computer-use-registry.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import {
  COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
  COMPUTER_USE_HTTP_REASON,
  COMPUTER_USE_MAX_ARGUMENT_BYTES,
  COMPUTER_USE_MIN_TIMEOUT_MS,
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  COMPUTER_USE_UNLOCK_SCREEN_TOOL,
  CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY,
  DEFAULT_UI_TREE_BLOCKLIST_APPS,
  UI_TREE_BLOCKLIST_ACTION_LIST,
  applyUiTreeBlocklistMutation,
  computerUseDefaultTimeoutMs,
  computerUseMaxTimeoutMs,
  encodeComputerUseHttpEnvelope,
  formatUiTreeAppBlockedError,
  formatUiTreeAppBlockedMessage,
  isUiTreeBatchPreflightCandidate,
  matchBlockedUiTreeApp,
  parseStoredUiTreeBlocklistPref,
  parseUnlockScreenResult,
  serializeUiTreeBlocklistPref,
  utf8ByteLength,
  validateComputerUseFrame,
  validateComputerUseResultFrame,
  type ComputerUseFrame,
  type ComputerUseHttpEnvelope,
  type ComputerUseOutcome,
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
import { KVM_CAPABILITY, KVM_OCU_TOOLS } from '../../../shared/kvm.js';
import { REMOTE_DESKTOP_CAPABILITY } from '../../../shared/remote-desktop.js';
import { REMOTE_DESKTOP_CAPTURE_CAPABILITY } from '../../../shared/remote-desktop-platform.js';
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
  recordMachineActionDenial,
  settleMachineExecAuditIntent,
  stageMachineExecAuditIntent,
  type MachineExecAuditHandle,
  type MachineExecAuditResult,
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
import logger from '../util/logger.js';
import { resolveMachineTargetServerId } from '../share/machine-access.js';

const DEFAULT_RELAY_DEADLINE_BUFFER_MS = 30_000;
const ALLOWED_BODY_KEYS = new Set(['tool', 'arguments', 'timeoutMs', 'resourceOwner']);
const DESKTOP_CAPTURE_CAPABILITIES: readonly string[] = Object.values(REMOTE_DESKTOP_CAPTURE_CAPABILITY)
  .filter((cap) => cap !== REMOTE_DESKTOP_CAPTURE_CAPABILITY.KVM);

export type ComputerUseDispatcher = (
  targetServerId: string,
  frame: ComputerUseFrame,
  deadlineMs: number,
) => Promise<{ online: boolean; result?: ComputerUseResult }>;

export interface ComputerUseDispatchContext {
  userId: string;
  actorUserId?: string;
  isDaemon: boolean;
  sourceServerId: string;
}

async function defaultDispatcher(
  db: Database,
  context: ComputerUseDispatchContext,
  ...[targetServerId, frame, deadlineMs]: Parameters<ComputerUseDispatcher>
): ReturnType<ComputerUseDispatcher> {
  const bridge = WsBridge.get(targetServerId);
  if (!bridge.isDaemonConnected()) {
    const plugin = getLoadedEnterpriseServerPlugin();
    if (typeof plugin?.dispatchExternalComputerUse === 'function') {
      const ext = await plugin.dispatchExternalComputerUse(
        db,
        targetServerId,
        {
          tool: frame.tool,
          ...(frame.arguments !== undefined ? { arguments: frame.arguments } : {}),
          userId: context.userId,
          ...(context.actorUserId ? { actorUserId: context.actorUserId } : {}),
          clientRequestId: frame.correlationId,
          isDaemon: context.isDaemon,
          sourceServerId: context.sourceServerId,
        },
        deadlineMs,
      );
      if (ext.handled) {
        if (ext.result) {
          return {
            online: ext.online,
            result: {
              ...ext.result,
              correlationId: frame.correlationId,
            } as unknown as ComputerUseResult,
          };
        }
        return { online: ext.online };
      }
    }
    daemonPodRebalancer.requestDaemonRebalance(targetServerId, db);
    return { online: false };
  }
  const generation = bridge.daemonConnectionGeneration();
  const pending = registerPendingComputerUse(targetServerId, frame.correlationId, generation, deadlineMs);
  const sent = bridge.trySendComputerUse(JSON.stringify(frame), generation);
  if (sent !== 'sent') {
    cancelPendingComputerUse(frame.correlationId);
    if (sent === 'offline') daemonPodRebalancer.requestDaemonRebalance(targetServerId, db);
    return { online: false };
  }
  const result = await pending;
  return { online: true, ...(result ? { result } : {}) };
}

function pre(reason: NonNullable<ComputerUseHttpEnvelope['reason']>) {
  return encodeComputerUseHttpEnvelope('not_dispatched', undefined, reason);
}

function outcomeFor(dispatch: { online: boolean; result?: ComputerUseResult }): ComputerUseOutcome {
  if (!dispatch.online) return 'not_dispatched';
  if (!dispatch.result) return 'dispatched_no_result';
  return dispatch.result.ok ? 'completed' : 'tool_error';
}

export function computerUseRelayDeadlineMs(frame: Pick<ComputerUseFrame, 'tool' | 'timeoutMs'>): number {
  const nodeTimeout = Math.min(
    frame.timeoutMs ?? computerUseDefaultTimeoutMs(frame.tool),
    computerUseMaxTimeoutMs(frame.tool),
  );
  return nodeTimeout + DEFAULT_RELAY_DEADLINE_BUFFER_MS;
}

function settleExecAuditResultSafe(
  db: Database,
  targetServerId: string,
  correlationId: string,
  result: MachineExecAuditResult,
  handle?: MachineExecAuditHandle,
): void {
  try {
    const updated = handle !== undefined
      ? settleMachineExecAuditIntent(db, correlationId, result, handle)
      : settleMachineExecAuditIntent(db, correlationId, result);
    if (!updated) {
      logger.warn(
        { serverId: targetServerId, correlationId, outcome: result.outcome },
        'machine exec audit row was not updated',
      );
    }
  } catch (err) {
    logger.warn(
      {
        serverId: targetServerId,
        correlationId,
        outcome: result.outcome,
        error: err instanceof Error ? err.message : String(err),
      },
      'machine exec audit update failed',
    );
  }
}

async function recordActionDenialSafe(
  db: Database,
  denial: Parameters<typeof recordMachineActionDenial>[1],
): Promise<void> {
  try {
    const inserted = await recordMachineActionDenial(db, denial);
    if (!inserted) {
      logger.warn(
        { serverId: denial.targetServerId, correlationId: denial.correlationId, reason: denial.reason },
        'machine action denial row was not persisted',
      );
    }
  } catch (err) {
    logger.warn(
      {
        serverId: denial.targetServerId,
        correlationId: denial.correlationId,
        reason: denial.reason,
        error: err instanceof Error ? err.message : String(err),
      },
      'machine action denial audit failed',
    );
  }
}

function optionalStringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findPreflightBlockedUiTreeApp(
  tool: unknown,
  args: Record<string, unknown> | undefined,
  blocklist: readonly string[],
): string | null {
  if (blocklist.length === 0) return null;
  if (tool === COMPUTER_USE_ACCESSIBILITY_TREE_TOOL || tool === 'get_app_state') {
    return matchBlockedUiTreeApp([optionalStringValue(args?.app)], blocklist);
  }
  if (tool === 'action_batch' && Array.isArray(args?.steps)) {
    const topApp = optionalStringValue(args.app) ?? optionalStringValue(args.expectedApp);
    for (const step of args.steps) {
      if (!isPlainRecord(step)) continue;
      if (step.tool !== COMPUTER_USE_ACCESSIBILITY_TREE_TOOL && step.tool !== 'get_app_state') continue;
      const stepArgs = isPlainRecord(step.arguments) ? step.arguments : undefined;
      const matched = matchBlockedUiTreeApp([optionalStringValue(stepArgs?.app) ?? topApp], blocklist);
      if (matched) return matched;
    }
  }
  return null;
}

function downgradeLegacyBlockedReturnState(
  frame: ComputerUseFrame,
  blocklist: readonly string[],
): ComputerUseFrame {
  const args = frame.arguments;
  if (!args || blocklist.length === 0) return frame;
  const rawReturnState = typeof args.returnStateAfter === 'string' ? args.returnStateAfter : undefined;
  const effectiveReturnState = rawReturnState ?? (frame.tool === 'action_batch' ? 'app_state' : 'none');
  if (effectiveReturnState !== 'app_state' && effectiveReturnState !== 'snapshot') return frame;
  const candidates: Array<string | undefined> = [
    optionalStringValue(args.app),
    optionalStringValue(args.expectedApp),
  ];
  if (frame.tool === 'action_batch' && Array.isArray(args.steps)) {
    for (const step of args.steps) {
      if (!isPlainRecord(step) || !isPlainRecord(step.arguments)) continue;
      const stepApp = optionalStringValue(step.arguments.app);
      if (stepApp) candidates.push(stepApp);
    }
  }
  const explicitHit = matchBlockedUiTreeApp(candidates, blocklist);
  if (!explicitHit) return frame;
  return {
    ...frame,
    arguments: {
      ...args,
      returnStateAfter: 'none',
    },
  };
}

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
    const targetCaps = validateControlledNodeCapabilities(operational.target.controlled_capabilities);
    const targetSupportsUiTreeBlocklist = targetCaps.ok
      && targetCaps.value.includes(CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY);
    const hasDesktopCaptureCapability = targetCaps.ok && targetCaps.value.some((cap) => (
      cap === REMOTE_DESKTOP_CAPABILITY || DESKTOP_CAPTURE_CAPABILITIES.includes(cap)
    ));
    const isKvmOcuTool = (KVM_OCU_TOOLS as readonly string[]).includes(effectiveTool);
    const requestedReturnState = typeof effectiveArgs?.returnStateAfter === 'string'
      ? effectiveArgs.returnStateAfter
      : undefined;
    const requestsUiReturnState = requestedReturnState === 'app_state' || requestedReturnState === 'snapshot';
    const isHeadlessKvmTarget = targetCaps.ok
      && targetCaps.value.includes(KVM_CAPABILITY.AIKVM)
      && !targetSupportsUiTreeBlocklist
      && !hasDesktopCaptureCapability;
    // Headless KVM nodes have no OS accessibility tree; desktop/mixed-capability
    // nodes (Windows, Linux X11/PipeWire, macOS SCK), non-KVM tools (UI-tree /
    // action_batch), and requests asking for app_state/snapshot returnStateAfter
    // always keep full blocklist checks and legacy downgrade protection.
    const skipUiTreeBlocklist = isUnlockScreen
      || (isHeadlessKvmTarget && isKvmOcuTool && !requestsUiReturnState);
    let outboundFrame: ComputerUseFrame;
    if (!skipUiTreeBlocklist) {
      const rawBlocklist = await getUserPref(
        c.env.DB,
        blocklistOwnerUserId,
        COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
      );
      const blocklist = parseStoredUiTreeBlocklistPref(rawBlocklist);
      const preflightBlockedApp = findPreflightBlockedUiTreeApp(effectiveTool, effectiveArgs, blocklist);
      if (preflightBlockedApp) {
        return c.json(encodeComputerUseHttpEnvelope('tool_error', {
          correlationId,
          ok: false,
          tool: effectiveTool,
          content: [{ type: 'text', text: formatUiTreeAppBlockedMessage(preflightBlockedApp) }],
          durationMs: 0,
          error: formatUiTreeAppBlockedError(preflightBlockedApp),
        }));
      }
      if (!v.ok) {
        return c.json(pre(COMPUTER_USE_HTTP_REASON.INVALID_REQUEST), 400);
      }
      outboundFrame = targetSupportsUiTreeBlocklist
        ? { ...v.value, uiTreeBlocklist: blocklist }
        : downgradeLegacyBlockedReturnState(v.value, blocklist);
    } else {
      if (!v.ok) {
        return c.json(pre(COMPUTER_USE_HTTP_REASON.INVALID_REQUEST), 400);
      }
      outboundFrame = v.value;
    }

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
      const dispatchToTarget = dispatcher ?? ((tId, frame, deadlineMs) => defaultDispatcher(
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
