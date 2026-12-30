/**
 * Model-agnostic executor implementing `LiveControlExecutor` and all 6
 * standard tools defined in `shared/live-control.ts`.
 *
 * Safety invariants:
 * - Refuses pointer-coordinate actions in `wall_grid` mode (must switch_view first).
 * - Requires explicit one-time confirmation token for multi-machine `operate_fleet`
 *   when `confirmFleetBroadcast` is enabled.
 * - Immediately aborts in-flight HTTP actions on `stop_actions` or human manual
 *   interaction (`preemptTarget`).
 */
import {
  LIVE_CONTROL_ACTIONS,
  LIVE_CONTROL_TOOLS,
  LIVE_CONTROL_VIEW_MODES,
  normalizeCoordinateToPhysical,
  type LiveControlAction,
  type LiveControlActionPayload,
  type LiveControlExecutionResult,
  type LiveControlExecutor,
  type LiveControlToolName,
  type LiveControlViewMode,
} from '@shared/live-control.js';
import type { ComputerUseHttpEnvelope, ComputerUseToolName } from '@shared/computer-use.js';
import { invokeLiveControlComputerUse } from '../../api/live-control.js';
import { liveControlFleetRegistry, type RegisteredLiveTarget } from './fleet-registry.js';
import type { VisionSourceRouter } from './vision-router.js';

export interface LiveControlExecutorOptions {
  visionRouter: VisionSourceRouter;
  fleetConcurrency?: number;
  invokeComputerUse?: (
    targetServerIdOrNodeId: string,
    payload: { tool: ComputerUseToolName; arguments?: Record<string, unknown> },
    signal?: AbortSignal,
  ) => Promise<ComputerUseHttpEnvelope>;
  onPreempt?: (target: RegisteredLiveTarget | null, hostKey: string) => void;
}

const DEFAULT_FLEET_CONCURRENCY = 4;
const DEFAULT_FRAME_WIDTH = 1_920;
const DEFAULT_FRAME_HEIGHT = 1_080;

const POINTER_COORD_ACTIONS = new Set<LiveControlAction>([
  'click',
  'double_click',
  'right_click',
  'drag',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLiveControlAction(value: unknown): value is LiveControlAction {
  return typeof value === 'string' && (LIVE_CONTROL_ACTIONS as readonly string[]).includes(value);
}

function isLiveControlViewMode(value: unknown): value is LiveControlViewMode {
  return typeof value === 'string' && (LIVE_CONTROL_VIEW_MODES as readonly string[]).includes(value);
}

function randomConfirmToken(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function toRcuToolAndArgs(
  payload: LiveControlActionPayload,
  width: number,
  height: number,
): { tool: ComputerUseToolName; args: Record<string, unknown> } | { error: string } {
  switch (payload.action) {
    case 'click':
    case 'double_click':
    case 'right_click': {
      if (typeof payload.x !== 'number' || typeof payload.y !== 'number') {
        return { error: 'x and y coordinates are required' };
      }
      const pt = normalizeCoordinateToPhysical(payload.x, payload.y, width, height);
      return {
        tool: payload.action,
        args: { x: pt.x, y: pt.y, screen: true },
      };
    }
    case 'drag': {
      if (
        typeof payload.x !== 'number'
        || typeof payload.y !== 'number'
        || typeof payload.end_x !== 'number'
        || typeof payload.end_y !== 'number'
      ) {
        return { error: 'x, y, end_x, and end_y are required for drag' };
      }
      const start = normalizeCoordinateToPhysical(payload.x, payload.y, width, height);
      const end = normalizeCoordinateToPhysical(payload.end_x, payload.end_y, width, height);
      return {
        tool: 'drag',
        args: { from_x: start.x, from_y: start.y, to_x: end.x, to_y: end.y, screen: true },
      };
    }
    case 'scroll': {
      const pt = typeof payload.x === 'number' && typeof payload.y === 'number'
        ? normalizeCoordinateToPhysical(payload.x, payload.y, width, height)
        : undefined;
      return {
        tool: 'scroll',
        args: {
          ...(pt ? { x: pt.x, y: pt.y, screen: true } : {}),
          delta_x: typeof payload.delta_x === 'number' && Number.isFinite(payload.delta_x) ? payload.delta_x : 0,
          delta_y: typeof payload.delta_y === 'number' && Number.isFinite(payload.delta_y) ? payload.delta_y : 0,
        },
      };
    }
    case 'type_text': {
      if (typeof payload.text !== 'string' || payload.text.length === 0) {
        return { error: 'text is required for type_text' };
      }
      return { tool: 'type_text', args: { text: payload.text } };
    }
    case 'press_key': {
      if (typeof payload.key !== 'string' || payload.key.trim().length === 0) {
        return { error: 'key is required for press_key' };
      }
      return { tool: 'press_key', args: { key: payload.key.trim() } };
    }
    case 'open_url': {
      if (typeof payload.url !== 'string' || payload.url.trim().length === 0) {
        return { error: 'url is required for open_url' };
      }
      return { tool: 'browser_open', args: { url: payload.url.trim() } };
    }
  }
}

function tryWebRtcFallback(
  target: RegisteredLiveTarget,
  payload: LiveControlActionPayload,
): boolean {
  const conn = target.getConnection?.();
  if (!conn) return false;
  const snap = conn.current();
  if (!snap.inputEnabled) return false;

  const normPt = (x?: number, y?: number) => {
    if (typeof x !== 'number' || typeof y !== 'number') return undefined;
    return {
      x: Math.max(0, Math.min(1, x / 1_000)),
      y: Math.max(0, Math.min(1, y / 1_000)),
    };
  };

  switch (payload.action) {
    case 'click': {
      const pt = normPt(payload.x, payload.y);
      return conn.pointerClick('left', pt?.x, pt?.y);
    }
    case 'double_click': {
      const pt = normPt(payload.x, payload.y);
      const ok1 = conn.pointerClick('left', pt?.x, pt?.y);
      const ok2 = conn.pointerClick('left', pt?.x, pt?.y);
      return ok1 && ok2;
    }
    case 'right_click': {
      const pt = normPt(payload.x, payload.y);
      return conn.pointerClick('right', pt?.x, pt?.y);
    }
    case 'scroll': {
      const pt = normPt(payload.x, payload.y);
      return conn.wheel(payload.delta_x ?? 0, payload.delta_y ?? 0, pt?.x, pt?.y);
    }
    case 'type_text': {
      return typeof payload.text === 'string' && conn.text(payload.text);
    }
    case 'press_key': {
      if (typeof payload.key !== 'string' || !payload.key.trim()) return false;
      const key = payload.key.trim();
      const down = conn.key(key, key, true, false, { control: false, alt: false });
      const up = conn.key(key, key, false, false, { control: false, alt: false });
      return down && up;
    }
    case 'drag':
    case 'open_url':
      return false;
  }
}

function actionUsesCoordinates(payload: LiveControlActionPayload): boolean {
  if (POINTER_COORD_ACTIONS.has(payload.action)) return true;
  if (payload.action === 'scroll' && (typeof payload.x === 'number' || typeof payload.y === 'number')) {
    return true;
  }
  return false;
}

function summarizeAction(payload: LiveControlActionPayload): string {
  switch (payload.action) {
    case 'click':
    case 'double_click':
    case 'right_click':
      return `${payload.action}(${payload.x ?? '?'}, ${payload.y ?? '?'})`;
    case 'drag':
      return `drag(${payload.x ?? '?'},${payload.y ?? '?'} -> ${payload.end_x ?? '?'},${payload.end_y ?? '?'})`;
    case 'type_text':
      return `type_text(${(payload.text ?? '').slice(0, 24)})`;
    case 'press_key':
      return `press_key(${payload.key ?? ''})`;
    case 'scroll':
      return `scroll(${payload.delta_x ?? 0}, ${payload.delta_y ?? 0})`;
    case 'open_url':
      return `open_url(${payload.url ?? ''})`;
  }
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  const runners = Array.from({ length: count }, async () => {
    while (nextIdx < items.length) {
      const current = nextIdx;
      nextIdx += 1;
      results[current] = await worker(items[current]!);
    }
  });
  await Promise.all(runners);
  return results;
}

export class LiveControlActionExecutor implements LiveControlExecutor {
  private readonly visionRouter: VisionSourceRouter;
  private readonly fleetConcurrency: number;
  private readonly invokeComputerUseFn: NonNullable<LiveControlExecutorOptions['invokeComputerUse']>;
  private readonly onPreempt?: LiveControlExecutorOptions['onPreempt'];
  private readonly inflightControllers = new Map<string, Set<AbortController>>();

  constructor(options: LiveControlExecutorOptions) {
    this.visionRouter = options.visionRouter;
    this.fleetConcurrency = Math.max(1, options.fleetConcurrency ?? DEFAULT_FLEET_CONCURRENCY);
    this.invokeComputerUseFn = options.invokeComputerUse ?? invokeLiveControlComputerUse;
    this.onPreempt = options.onPreempt;
  }

  private registerController(hostKey: string): AbortController {
    const controller = new AbortController();
    let set = this.inflightControllers.get(hostKey);
    if (!set) {
      set = new Set();
      this.inflightControllers.set(hostKey, set);
    }
    set.add(controller);
    return controller;
  }

  private unregisterController(hostKey: string, controller: AbortController): void {
    const set = this.inflightControllers.get(hostKey);
    if (!set) return;
    set.delete(controller);
    if (set.size === 0) this.inflightControllers.delete(hostKey);
  }

  preemptTarget(hostKeyOrId: string): boolean {
    const target = liveControlFleetRegistry.getRegisteredTarget(hostKeyOrId) ?? null;
    const key = target?.hostKey ?? hostKeyOrId;
    const controllers = this.inflightControllers.get(key);
    let abortedAny = false;
    if (controllers) {
      for (const controller of controllers) {
        controller.abort('human_preempt');
        abortedAny = true;
      }
      this.inflightControllers.delete(key);
    }
    liveControlFleetRegistry.setTargetHighlight(key, 'idle');
    if (abortedAny || target) {
      liveControlFleetRegistry.appendActionLog({
        tool: 'human_preempt',
        targetId: key,
        summary: `Human took over ${target?.displayName ?? key}`,
        ok: true,
      });
      this.onPreempt?.(target, key);
    }
    return abortedAny;
  }

  async stopActions(targetId?: string): Promise<void> {
    if (targetId) {
      const target = liveControlFleetRegistry.getRegisteredTarget(targetId);
      const key = target?.hostKey ?? targetId;
      const set = this.inflightControllers.get(key);
      if (set) {
        for (const controller of set) controller.abort('stop_actions');
        this.inflightControllers.delete(key);
      }
      liveControlFleetRegistry.setTargetHighlight(key, 'idle');
      const pending = liveControlFleetRegistry.getState().pendingFleetConfirmation;
      if (pending && pending.targetIds.includes(key)) {
        liveControlFleetRegistry.patchState({ pendingFleetConfirmation: null });
      }
      liveControlFleetRegistry.appendActionLog({
        tool: LIVE_CONTROL_TOOLS.STOP_ACTIONS,
        targetId: key,
        summary: `Stopped actions on ${target?.displayName ?? key}`,
        ok: true,
      });
      return;
    }

    for (const [key, set] of this.inflightControllers.entries()) {
      for (const controller of set) controller.abort('stop_actions');
      liveControlFleetRegistry.setTargetHighlight(key, 'idle');
    }
    this.inflightControllers.clear();
    liveControlFleetRegistry.patchState({ pendingFleetConfirmation: null });
    liveControlFleetRegistry.appendActionLog({
      tool: LIVE_CONTROL_TOOLS.STOP_ACTIONS,
      summary: 'Emergency stop all live-control actions',
      ok: true,
    });
  }

  private resolveTargetSize(target: RegisteredLiveTarget): { width: number; height: number } {
    const dim = this.visionRouter.getLastFrameDimensions(target.hostKey);
    if (dim && dim.width > 0 && dim.height > 0) return dim;
    return {
      width: target.width && target.width > 0 ? target.width : DEFAULT_FRAME_WIDTH,
      height: target.height && target.height > 0 ? target.height : DEFAULT_FRAME_HEIGHT,
    };
  }

  private resolveSingleTarget(targetRef?: string): RegisteredLiveTarget | null {
    if (typeof targetRef === 'string' && targetRef.trim()) {
      return liveControlFleetRegistry.getRegisteredTarget(targetRef) ?? null;
    }
    const state = liveControlFleetRegistry.getState();
    if (state.focusedTargetId) {
      const focused = liveControlFleetRegistry.getRegisteredTarget(state.focusedTargetId);
      if (focused) return focused;
    }
    if (state.viewMode === 'local') {
      return liveControlFleetRegistry.getLocalTarget();
    }
    return liveControlFleetRegistry.getAllRegisteredTargets().find((t) => t.online) ?? liveControlFleetRegistry.getLocalTarget();
  }

  private resolveFleetTargets(rawTargets: unknown): RegisteredLiveTarget[] {
    const pool = liveControlFleetRegistry.getAllRegisteredTargets().filter((t) => t.online);
    if (rawTargets === 'all') {
      return pool;
    }
    if (Array.isArray(rawTargets)) {
      const seen = new Set<string>();
      const out: RegisteredLiveTarget[] = [];
      for (const item of rawTargets) {
        if (typeof item !== 'string') continue;
        const resolved = liveControlFleetRegistry.getRegisteredTarget(item);
        if (!resolved || seen.has(resolved.hostKey)) continue;
        seen.add(resolved.hostKey);
        out.push(resolved);
      }
      return out;
    }
    if (isPlainRecord(rawTargets) && typeof rawTargets.os === 'string') {
      const filterOs = rawTargets.os.trim().toLowerCase();
      return pool.filter((t) => (t.os ?? '').toString().toLowerCase() === filterOs);
    }
    return [];
  }

  private async dispatchSingleAction(
    target: RegisteredLiveTarget,
    payload: LiveControlActionPayload,
  ): Promise<LiveControlExecutionResult> {
    const started = Date.now();
    if (!target.online) {
      return { ok: false, targetId: target.hostKey, error: 'target_offline', durationMs: 0 };
    }
    if (!target.canExecute) {
      return { ok: false, targetId: target.hostKey, error: 'execute_not_permitted', durationMs: 0 };
    }

    const { width, height } = this.resolveTargetSize(target);
    const mapped = toRcuToolAndArgs(payload, width, height);
    if ('error' in mapped) {
      return { ok: false, targetId: target.hostKey, error: mapped.error, durationMs: 0 };
    }

    const controller = this.registerController(target.hostKey);
    liveControlFleetRegistry.setTargetHighlight(target.hostKey, 'acting');
    try {
      const rcuTargetId = target.serverId || target.nodeId || target.hostKey;
      const env = await this.invokeComputerUseFn(
        rcuTargetId,
        { tool: mapped.tool, arguments: mapped.args },
        controller.signal,
      );
      const ok = env.outcome === 'completed' && env.result?.ok === true;
      if (ok) {
        return {
          ok: true,
          targetId: target.hostKey,
          message: `${summarizeAction(payload)} completed on ${target.displayName}`,
          durationMs: Date.now() - started,
        };
      }
      // Fallback to live WebRTC DataChannel when RCU is unavailable and connection allows input.
      if (tryWebRtcFallback(target, payload)) {
        return {
          ok: true,
          targetId: target.hostKey,
          message: `${summarizeAction(payload)} sent via live desktop channel on ${target.displayName}`,
          durationMs: Date.now() - started,
        };
      }
      return {
        ok: false,
        targetId: target.hostKey,
        error: env.result?.error || env.reason || env.outcome,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      if (controller.signal.aborted) {
        return {
          ok: false,
          targetId: target.hostKey,
          error: 'aborted',
          durationMs: Date.now() - started,
        };
      }
      if (tryWebRtcFallback(target, payload)) {
        return {
          ok: true,
          targetId: target.hostKey,
          message: `${summarizeAction(payload)} sent via live desktop channel on ${target.displayName}`,
          durationMs: Date.now() - started,
        };
      }
      return {
        ok: false,
        targetId: target.hostKey,
        error: err instanceof Error ? err.message : 'execution_failed',
        durationMs: Date.now() - started,
      };
    } finally {
      this.unregisterController(target.hostKey, controller);
      const isFocused = liveControlFleetRegistry.getState().focusedTargetId === target.hostKey
        && liveControlFleetRegistry.getState().viewMode !== 'wall_grid';
      liveControlFleetRegistry.setTargetHighlight(target.hostKey, isFocused ? 'viewing' : 'idle');
    }
  }

  private async dispatchBatchSteps(
    target: RegisteredLiveTarget,
    steps: LiveControlActionPayload[],
  ): Promise<LiveControlExecutionResult> {
    const started = Date.now();
    if (!target.online) {
      return { ok: false, targetId: target.hostKey, error: 'target_offline', durationMs: 0 };
    }
    if (!target.canExecute) {
      return { ok: false, targetId: target.hostKey, error: 'execute_not_permitted', durationMs: 0 };
    }

    const { width, height } = this.resolveTargetSize(target);
    const mappedSteps: Array<{ tool: ComputerUseToolName; arguments: Record<string, unknown> }> = [];
    for (const step of steps) {
      const mapped = toRcuToolAndArgs(step, width, height);
      if ('error' in mapped) {
        return { ok: false, targetId: target.hostKey, error: mapped.error, durationMs: 0 };
      }
      mappedSteps.push({ tool: mapped.tool, arguments: mapped.args });
    }

    const controller = this.registerController(target.hostKey);
    liveControlFleetRegistry.setTargetHighlight(target.hostKey, 'acting');
    try {
      const rcuTargetId = target.serverId || target.nodeId || target.hostKey;
      const env = await this.invokeComputerUseFn(
        rcuTargetId,
        { tool: 'action_batch', arguments: { steps: mappedSteps } },
        controller.signal,
      );
      const ok = env.outcome === 'completed' && env.result?.ok === true;
      return {
        ok,
        targetId: target.hostKey,
        ...(ok
          ? { message: `batch(${steps.length}) completed on ${target.displayName}` }
          : { error: env.result?.error || env.reason || env.outcome }),
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        targetId: target.hostKey,
        error: controller.signal.aborted
          ? 'aborted'
          : (err instanceof Error ? err.message : 'execution_failed'),
        durationMs: Date.now() - started,
      };
    } finally {
      this.unregisterController(target.hostKey, controller);
      const isFocused = liveControlFleetRegistry.getState().focusedTargetId === target.hostKey
        && liveControlFleetRegistry.getState().viewMode !== 'wall_grid';
      liveControlFleetRegistry.setTargetHighlight(target.hostKey, isFocused ? 'viewing' : 'idle');
    }
  }

  async confirmPendingFleetAction(): Promise<unknown> {
    const pending = liveControlFleetRegistry.getState().pendingFleetConfirmation;
    if (!pending) return { ok: false, error: 'no_pending_confirmation' };
    return this.executeFleet({ ...pending.toolArgs, confirm_token: pending.token }, pending.token);
  }

  rejectPendingFleetAction(): void {
    const pending = liveControlFleetRegistry.getState().pendingFleetConfirmation;
    if (!pending) return;
    liveControlFleetRegistry.patchState({ pendingFleetConfirmation: null });
    liveControlFleetRegistry.appendActionLog({
      tool: LIVE_CONTROL_TOOLS.OPERATE_FLEET,
      summary: `Rejected fleet broadcast (${pending.targetNames.join(', ')})`,
      ok: false,
    });
  }

  private async executeFleet(
    args: Record<string, unknown>,
    approvedToken?: string,
  ): Promise<unknown> {
    const targets = this.resolveFleetTargets(args.targets);
    if (targets.length === 0) {
      return { ok: false, error: 'no_matching_targets', results: [] };
    }

    const hasBatch = Array.isArray(args.batch_steps) && args.batch_steps.length > 0;
    const hasAction = isLiveControlAction(args.action);
    if ((hasBatch && hasAction) || (!hasBatch && !hasAction)) {
      return { ok: false, error: 'specify_either_action_or_batch_steps' };
    }

    const payloads: LiveControlActionPayload[] = hasBatch
      ? (args.batch_steps as unknown[]).filter(isPlainRecord).map((s) => s as unknown as LiveControlActionPayload).filter((s) => isLiveControlAction(s.action))
      : [args as unknown as LiveControlActionPayload];
    if (payloads.length === 0) {
      return { ok: false, error: 'invalid_fleet_action' };
    }

    // Wall-grid blind-click guard across fleet broadcasts too.
    if (
      liveControlFleetRegistry.getState().viewMode === 'wall_grid'
      && payloads.some(actionUsesCoordinates)
    ) {
      return {
        ok: false,
        error: 'wall_grid_coordinates_forbidden',
        message: 'Cannot execute coordinate actions while viewing wall_grid. Call switch_view("single", target) first.',
      };
    }

    const uiState = liveControlFleetRegistry.getState();
    const submittedToken = approvedToken ?? (typeof args.confirm_token === 'string' ? args.confirm_token.trim() : '');
    const pending = uiState.pendingFleetConfirmation;
    const tokenMatches = Boolean(pending && submittedToken && pending.token === submittedToken);

    if (uiState.confirmFleetBroadcast && targets.length > 1 && !tokenMatches) {
      const token = randomConfirmToken();
      const actionLabel = hasBatch ? `batch(${payloads.length})` : summarizeAction(payloads[0]!);
      const targetNames = targets.map((t) => t.displayName);
      liveControlFleetRegistry.patchState({
        pendingFleetConfirmation: {
          token,
          summary: `${actionLabel} -> ${targetNames.join(', ')}`,
          targetIds: targets.map((t) => t.hostKey),
          targetNames,
          actionLabel,
          toolArgs: { ...args },
          createdAt: Date.now(),
        },
      });
      return {
        ok: false,
        confirmationRequired: true,
        confirmToken: token,
        targets: targets.map((t) => ({ id: t.hostKey, name: t.displayName })),
        message: `User confirmation required before running ${actionLabel} on ${targets.length} machines.`,
      };
    }

    if (tokenMatches) {
      liveControlFleetRegistry.patchState({ pendingFleetConfirmation: null });
    }

    const results = await runWithConcurrency(targets, this.fleetConcurrency, async (target) => (
      hasBatch
        ? this.dispatchBatchSteps(target, payloads)
        : this.dispatchSingleAction(target, payloads[0]!)
    ));

    const succeeded = results.filter((r) => r.ok).length;
    const failed = results.length - succeeded;
    liveControlFleetRegistry.appendActionLog({
      tool: LIVE_CONTROL_TOOLS.OPERATE_FLEET,
      summary: `${hasBatch ? `batch(${payloads.length})` : summarizeAction(payloads[0]!)} -> ${succeeded}/${results.length} ok`,
      ok: failed === 0,
    });
    return {
      ok: failed === 0,
      succeeded,
      failed,
      results,
    };
  }

  async executeTool(
    tool: LiveControlToolName,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    switch (tool) {
      case LIVE_CONTROL_TOOLS.LIST_MACHINES: {
        const machines = liveControlFleetRegistry.listTargets();
        const state = liveControlFleetRegistry.getState();
        return {
          ok: true,
          viewMode: state.viewMode,
          focusedTargetId: state.focusedTargetId,
          machines,
        };
      }
      case LIVE_CONTROL_TOOLS.SWITCH_VIEW: {
        if (!isLiveControlViewMode(args.mode)) {
          return { ok: false, error: 'invalid_view_mode' };
        }
        const targetRef = typeof args.target === 'string' ? args.target : undefined;
        const switched = this.visionRouter.setViewMode(args.mode, targetRef);
        liveControlFleetRegistry.appendActionLog({
          tool,
          targetId: switched.focusedTargetId ?? undefined,
          summary: `switch_view(${switched.mode}${switched.focusedTargetId ? `, ${switched.focusedTargetId}` : ''})`,
          ok: true,
        });
        return { ok: true, ...switched };
      }
      case LIVE_CONTROL_TOOLS.INSPECT_SCREEN: {
        const targetRef = typeof args.target === 'string' ? args.target : undefined;
        const includeImage = args.include_image !== false;
        const frame = await this.visionRouter.captureFrame(targetRef, { maxWidth: 1_280, quality: 0.8 });
        if (!frame) {
          return { ok: false, error: 'screen_unavailable' };
        }
        return {
          ok: true,
          targetId: frame.targetId,
          width: frame.width,
          height: frame.height,
          capturedAt: frame.capturedAt,
          ...(includeImage ? { image: frame } : {}),
        };
      }
      case LIVE_CONTROL_TOOLS.OPERATE_MACHINE: {
        if (!isLiveControlAction(args.action)) {
          return { ok: false, error: 'invalid_action' };
        }
        const payload = args as unknown as LiveControlActionPayload;
        if (
          liveControlFleetRegistry.getState().viewMode === 'wall_grid'
          && actionUsesCoordinates(payload)
        ) {
          return {
            ok: false,
            error: 'wall_grid_coordinates_forbidden',
            message: 'Cannot click or drag coordinates in wall_grid mode. Call switch_view("single", target) first.',
          };
        }
        const target = this.resolveSingleTarget(typeof args.target === 'string' ? args.target : undefined);
        if (!target) {
          return { ok: false, error: 'target_not_found' };
        }
        const result = await this.dispatchSingleAction(target, payload);
        liveControlFleetRegistry.appendActionLog({
          tool,
          targetId: target.hostKey,
          summary: `${summarizeAction(payload)} on ${target.displayName}${result.ok ? '' : ` (${result.error})`}`,
          ok: result.ok,
          durationMs: result.durationMs,
        });
        return result;
      }
      case LIVE_CONTROL_TOOLS.OPERATE_FLEET: {
        return this.executeFleet(args);
      }
      case LIVE_CONTROL_TOOLS.STOP_ACTIONS: {
        const targetId = typeof args.target === 'string' && args.target.trim() ? args.target.trim() : undefined;
        await this.stopActions(targetId);
        return { ok: true, stopped: targetId ?? 'all' };
      }
    }
  }
}
