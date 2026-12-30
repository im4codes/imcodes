/**
 * Shared Computer Use (RCU) target dispatch, UI-tree blocklist preflight,
 * legacy `returnStateAfter` downgrade, and audit settlement helpers reused by
 * both daemon (`/api/machine/computer-use`) and human live-control
 * (`/api/live-control/computer-use`) routes.
 */
import type { Database } from '../db/client.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import { registerPendingComputerUse, cancelPendingComputerUse } from '../ws/computer-use-registry.js';
import {
  COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY,
  computerUseDefaultTimeoutMs,
  computerUseMaxTimeoutMs,
  encodeComputerUseHttpEnvelope,
  formatUiTreeAppBlockedError,
  formatUiTreeAppBlockedMessage,
  matchBlockedUiTreeApp,
  parseStoredUiTreeBlocklistPref,
  type ComputerUseFrame,
  type ComputerUseHttpEnvelope,
  type ComputerUseOutcome,
  type ComputerUseResult,
  type ComputerUseToolName,
} from '../../../shared/computer-use.js';
import { validateControlledNodeCapabilities } from '../../../shared/controlled-node-capabilities.js';
import { KVM_CAPABILITY, KVM_OCU_TOOLS } from '../../../shared/kvm.js';
import { REMOTE_DESKTOP_CAPABILITY } from '../../../shared/remote-desktop.js';
import { REMOTE_DESKTOP_CAPTURE_CAPABILITY } from '../../../shared/remote-desktop-platform.js';
import { getUserPref } from '../db/queries.js';
import {
  recordMachineActionDenial,
  settleMachineExecAuditIntent,
  type MachineExecAuditHandle,
  type MachineExecAuditResult,
} from '../security/machine-exec-audit.js';
import logger from '../util/logger.js';

export const DEFAULT_COMPUTER_USE_RELAY_DEADLINE_BUFFER_MS = 30_000;
export const DESKTOP_CAPTURE_CAPABILITIES: readonly string[] = Object.values(REMOTE_DESKTOP_CAPTURE_CAPABILITY)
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

export function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalStringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function computerUsePre(reason: NonNullable<ComputerUseHttpEnvelope['reason']>) {
  return encodeComputerUseHttpEnvelope('not_dispatched', undefined, reason);
}

export function outcomeFor(dispatch: { online: boolean; result?: ComputerUseResult }): ComputerUseOutcome {
  if (!dispatch.online) return 'not_dispatched';
  if (!dispatch.result) return 'dispatched_no_result';
  return dispatch.result.ok ? 'completed' : 'tool_error';
}

export function computerUseRelayDeadlineMs(frame: Pick<ComputerUseFrame, 'tool' | 'timeoutMs'>): number {
  const nodeTimeout = Math.min(
    frame.timeoutMs ?? computerUseDefaultTimeoutMs(frame.tool),
    computerUseMaxTimeoutMs(frame.tool),
  );
  return nodeTimeout + DEFAULT_COMPUTER_USE_RELAY_DEADLINE_BUFFER_MS;
}

export async function dispatchComputerUseToTarget(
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

export function findPreflightBlockedUiTreeApp(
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
      if (!isPlainObjectRecord(step)) continue;
      if (step.tool !== COMPUTER_USE_ACCESSIBILITY_TREE_TOOL && step.tool !== 'get_app_state') continue;
      const stepArgs = isPlainObjectRecord(step.arguments) ? step.arguments : undefined;
      const matched = matchBlockedUiTreeApp([optionalStringValue(stepArgs?.app) ?? topApp], blocklist);
      if (matched) return matched;
    }
  }
  return null;
}

export function downgradeLegacyBlockedReturnState(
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
      if (!isPlainObjectRecord(step) || !isPlainObjectRecord(step.arguments)) continue;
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

export async function applyUiTreeBlocklistPreflight(
  db: Database,
  input: {
    blocklistOwnerUserId: string;
    controlledCapabilities: unknown;
    effectiveTool: ComputerUseToolName;
    effectiveArgs: Record<string, unknown> | undefined;
    correlationId: string;
    isUnlockScreen?: boolean;
    validatedFrame: ComputerUseFrame | null;
  },
): Promise<
  | { blocked: true; envelope: ComputerUseHttpEnvelope }
  | { blocked: false; invalid: true }
  | { blocked: false; invalid: false; outboundFrame: ComputerUseFrame }
> {
  const targetCaps = validateControlledNodeCapabilities(input.controlledCapabilities);
  const targetSupportsUiTreeBlocklist = targetCaps.ok
    && targetCaps.value.includes(CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY);
  const hasDesktopCaptureCapability = targetCaps.ok && targetCaps.value.some((cap) => (
    cap === REMOTE_DESKTOP_CAPABILITY || DESKTOP_CAPTURE_CAPABILITIES.includes(cap)
  ));
  const isKvmOcuTool = (KVM_OCU_TOOLS as readonly string[]).includes(input.effectiveTool);
  const requestedReturnState = typeof input.effectiveArgs?.returnStateAfter === 'string'
    ? input.effectiveArgs.returnStateAfter
    : undefined;
  const requestsUiReturnState = requestedReturnState === 'app_state' || requestedReturnState === 'snapshot';
  const isHeadlessKvmTarget = targetCaps.ok
    && targetCaps.value.includes(KVM_CAPABILITY.AIKVM)
    && !targetSupportsUiTreeBlocklist
    && !hasDesktopCaptureCapability;
  // Headless KVM nodes have no OS accessibility tree; desktop/mixed-capability
  // nodes, non-KVM tools (UI-tree / action_batch), and requests asking for
  // app_state/snapshot returnStateAfter always keep full blocklist checks and
  // legacy downgrade protection.
  const skipUiTreeBlocklist = Boolean(input.isUnlockScreen)
    || (isHeadlessKvmTarget && isKvmOcuTool && !requestsUiReturnState);

  if (skipUiTreeBlocklist) {
    if (!input.validatedFrame) return { blocked: false, invalid: true };
    return { blocked: false, invalid: false, outboundFrame: input.validatedFrame };
  }

  const rawBlocklist = await getUserPref(
    db,
    input.blocklistOwnerUserId,
    COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  );
  const blocklist = parseStoredUiTreeBlocklistPref(rawBlocklist);
  const preflightBlockedApp = findPreflightBlockedUiTreeApp(input.effectiveTool, input.effectiveArgs, blocklist);
  if (preflightBlockedApp) {
    return {
      blocked: true,
      envelope: encodeComputerUseHttpEnvelope('tool_error', {
        correlationId: input.correlationId,
        ok: false,
        tool: input.effectiveTool,
        content: [{ type: 'text', text: formatUiTreeAppBlockedMessage(preflightBlockedApp) }],
        durationMs: 0,
        error: formatUiTreeAppBlockedError(preflightBlockedApp),
      }),
    };
  }
  if (!input.validatedFrame) return { blocked: false, invalid: true };
  const outboundFrame = targetSupportsUiTreeBlocklist
    ? { ...input.validatedFrame, uiTreeBlocklist: blocklist }
    : downgradeLegacyBlockedReturnState(input.validatedFrame, blocklist);
  return { blocked: false, invalid: false, outboundFrame };
}

export function settleExecAuditResultSafe(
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

export async function recordActionDenialSafe(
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
