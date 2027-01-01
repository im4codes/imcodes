/**
 * Model-agnostic executor implementing `LiveControlExecutor` and all 6
 * standard tools defined in `shared/live-control.ts`.
 *
 * Safety invariants:
 * - Shared `isViewAllowedForPayloads()` guard runs at tool entry, confirm,
 *   dequeue, right before RCU dispatch, and before any WebRTC fallback so
 *   switching back to `wall_grid` always blocks coordinate actions.
 * - Multi-machine confirmation freezes exact canonical targets + action payload;
 *   confirm_token is NEVER exposed to the model.
 * - CancelScope binds `accountEpoch` + `globalCancelEpoch` + `targetCancelEpochs`
 *   so account reset, logout, disconnect, stop, and human preemption block all
 *   queued dispatches and late log/highlight writes.
 * - Only falls back to WebRTC DataChannel on explicit `not_dispatched` +
 *   `target_unavailable` (never replays uncertain or denied RCU calls).
 * - Structured action/mode descriptors store i18n keys + params (zero hardcoded
 *   English action/mode names leaked into non-English UI).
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
import {
  COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
  type ComputerUseHttpEnvelope,
  type ComputerUseToolName,
} from '@shared/computer-use.js';
import { invokeLiveControlComputerUse } from '../../api/live-control.js';
import {
  liveControlFleetRegistry,
  type FrozenFleetTarget,
  type RegisteredLiveTarget,
} from './fleet-registry.js';
import {
  compactUiTreeElements,
  parseAccessibilityTreeContent,
  resolveUiTreeElement,
  uiTreeElementCenter,
} from './ui-tree.js';
import type { VisionSourceRouter } from './vision-router.js';

export interface LiveControlBrainToolHandlers {
  dispatchToBrain: (args: Record<string, unknown>) => Record<string, unknown>;
  queryTaskStatus: (args: Record<string, unknown>) => Record<string, unknown>;
  stopTask: (args: Record<string, unknown>) => Record<string, unknown>;
  getSessionHistory?: (args: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface LiveControlExecutorOptions {
  visionRouter: VisionSourceRouter;
  fleetConcurrency?: number;
  invokeComputerUse?: (
    targetServerIdOrNodeId: string,
    payload: { tool: ComputerUseToolName; arguments?: Record<string, unknown> },
    signalOrOptions?: AbortSignal | { signal?: AbortSignal; accountUserId?: string | null },
  ) => Promise<ComputerUseHttpEnvelope>;
  onPreempt?: (target: RegisteredLiveTarget | null, hostKey: string) => void;
  brainHandlers?: LiveControlBrainToolHandlers;
}

interface CancelScope {
  accountEpoch: number;
  globalEpoch: number;
  targetEpochs: Map<string, number>;
  jobController: AbortController;
}

const DEFAULT_FLEET_CONCURRENCY = 4;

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
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function payloadRequestsUiTree(payload: LiveControlActionPayload): boolean {
  if (typeof payload.target_text === 'string' && payload.target_text.trim().length > 0) return true;
  if (typeof payload.element_id === 'string' && payload.element_id.trim().length > 0) return true;
  return payload.use_ui_tree === true;
}

function actionUsesCoordinates(payload: LiveControlActionPayload): boolean {
  if (POINTER_COORD_ACTIONS.has(payload.action)) return true;
  if (payloadRequestsUiTree(payload)) return true;
  if (payload.action === 'scroll' && (typeof payload.x === 'number' || typeof payload.y === 'number')) {
    return true;
  }
  return false;
}

function isViewAllowedForPayloads(payloads: readonly LiveControlActionPayload[]): boolean {
  return !(
    liveControlFleetRegistry.getState().viewMode === 'wall_grid'
    && payloads.some(actionUsesCoordinates)
  );
}

function actionI18nParams(payload: LiveControlActionPayload): Record<string, string | number> {
  switch (payload.action) {
    case 'click':
    case 'double_click':
    case 'right_click':
      return {
        actionKind: payload.action,
        detail: payload.target_text || payload.element_id || `${payload.x ?? '?'}, ${payload.y ?? '?'}`,
      };
    case 'drag':
      return {
        actionKind: 'drag',
        detail: `${payload.x ?? '?'},${payload.y ?? '?'} → ${payload.end_x ?? '?'},${payload.end_y ?? '?'}`,
      };
    case 'type_text':
      return { actionKind: 'type_text', detail: (payload.text ?? '').slice(0, 24) };
    case 'press_key':
      return { actionKind: 'press_key', detail: payload.key ?? '' };
    case 'scroll':
      return { actionKind: 'scroll', detail: `${payload.delta_x ?? 0}, ${payload.delta_y ?? 0}` };
    case 'open_url':
      return { actionKind: 'open_url', detail: payload.url ?? '' };
  }
}

function toRcuToolAndArgs(
  payload: LiveControlActionPayload,
  physicalSize: { width: number; height: number } | null,
): { tool: ComputerUseToolName; args: Record<string, unknown> } | { error: string } {
  const requireSize = () => {
    if (!physicalSize || physicalSize.width <= 0 || physicalSize.height <= 0) {
      return null;
    }
    return physicalSize;
  };
  switch (payload.action) {
    case 'click':
    case 'double_click':
    case 'right_click': {
      if (typeof payload.x !== 'number' || typeof payload.y !== 'number') {
        return { error: 'invalid_coordinates' };
      }
      const size = requireSize();
      if (!size) return { error: 'unknown_physical_resolution' };
      const pt = normalizeCoordinateToPhysical(payload.x, payload.y, size.width, size.height);
      return { tool: payload.action, args: { x: pt.x, y: pt.y, screen: true } };
    }
    case 'drag': {
      if (
        typeof payload.x !== 'number'
        || typeof payload.y !== 'number'
        || typeof payload.end_x !== 'number'
        || typeof payload.end_y !== 'number'
      ) {
        return { error: 'invalid_coordinates' };
      }
      const size = requireSize();
      if (!size) return { error: 'unknown_physical_resolution' };
      const start = normalizeCoordinateToPhysical(payload.x, payload.y, size.width, size.height);
      const end = normalizeCoordinateToPhysical(payload.end_x, payload.end_y, size.width, size.height);
      return {
        tool: 'drag',
        args: { from_x: start.x, from_y: start.y, to_x: end.x, to_y: end.y, screen: true },
      };
    }
    case 'scroll': {
      const hasPoint = typeof payload.x === 'number' && typeof payload.y === 'number';
      let pt: { x: number; y: number } | undefined;
      if (hasPoint) {
        const size = requireSize();
        if (!size) return { error: 'unknown_physical_resolution' };
        pt = normalizeCoordinateToPhysical(payload.x!, payload.y!, size.width, size.height);
      }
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
        return { error: 'invalid_text' };
      }
      return { tool: 'type_text', args: { text: payload.text } };
    }
    case 'press_key': {
      if (typeof payload.key !== 'string' || payload.key.trim().length === 0) {
        return { error: 'invalid_key' };
      }
      return { tool: 'press_key', args: { key: payload.key.trim() } };
    }
    case 'open_url': {
      if (typeof payload.url !== 'string' || payload.url.trim().length === 0) {
        return { error: 'invalid_url' };
      }
      return { tool: 'browser_open', args: { url: payload.url.trim() } };
    }
  }
}

function tryWebRtcNormalizedFallback(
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

function isSafeToFallbackFromRcu(env: ComputerUseHttpEnvelope): boolean {
  return env.outcome === 'not_dispatched' && env.reason === 'target_unavailable';
}

function freezeTarget(target: RegisteredLiveTarget): FrozenFleetTarget {
  return {
    hostKey: target.hostKey,
    serverId: target.serverId,
    nodeId: target.nodeId,
    accountUserId: target.accountUserId ?? null,
    displayName: target.displayName,
    os: target.os ?? null,
    width: target.width,
    height: target.height,
  };
}

export class LiveControlActionExecutor implements LiveControlExecutor {
  private readonly visionRouter: VisionSourceRouter;
  private readonly fleetConcurrency: number;
  private readonly invokeComputerUseFn: NonNullable<LiveControlExecutorOptions['invokeComputerUse']>;
  private readonly onPreempt?: LiveControlExecutorOptions['onPreempt'];
  private readonly brainHandlers?: LiveControlBrainToolHandlers;
  private readonly inflightControllers = new Map<string, Set<AbortController>>();
  private readonly activeJobControllers = new Set<AbortController>();
  private readonly targetCancelEpochs = new Map<string, number>();
  private globalCancelEpoch = 0;

  constructor(options: LiveControlExecutorOptions) {
    this.visionRouter = options.visionRouter;
    this.fleetConcurrency = Math.max(1, options.fleetConcurrency ?? DEFAULT_FLEET_CONCURRENCY);
    this.invokeComputerUseFn = options.invokeComputerUse ?? invokeLiveControlComputerUse;
    this.onPreempt = options.onPreempt;
    this.brainHandlers = options.brainHandlers;
  }

  private getTargetEpoch(hostKey: string): number {
    return this.targetCancelEpochs.get(hostKey) ?? 0;
  }

  private createCancelScope(targets: readonly RegisteredLiveTarget[]): CancelScope {
    const jobController = new AbortController();
    this.activeJobControllers.add(jobController);
    const targetEpochs = new Map<string, number>();
    for (const t of targets) {
      targetEpochs.set(t.hostKey, this.getTargetEpoch(t.hostKey));
    }
    return {
      accountEpoch: liveControlFleetRegistry.getAccountEpoch(),
      globalEpoch: this.globalCancelEpoch,
      targetEpochs,
      jobController,
    };
  }

  private releaseCancelScope(scope: CancelScope): void {
    this.activeJobControllers.delete(scope.jobController);
  }

  private isSessionAlive(scope: CancelScope): boolean {
    return scope.accountEpoch === liveControlFleetRegistry.getAccountEpoch()
      && scope.globalEpoch === this.globalCancelEpoch;
  }

  private isCancelled(scope: CancelScope, hostKey: string): boolean {
    if (!this.isSessionAlive(scope)) return true;
    if (scope.jobController.signal.aborted) return true;
    const expectedTargetEpoch = scope.targetEpochs.get(hostKey);
    if (expectedTargetEpoch !== undefined && expectedTargetEpoch !== this.getTargetEpoch(hostKey)) {
      return true;
    }
    return false;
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
    this.targetCancelEpochs.set(key, this.getTargetEpoch(key) + 1);
    const controllers = this.inflightControllers.get(key);
    let abortedAny = false;
    if (controllers) {
      for (const controller of controllers) {
        controller.abort('human_preempt');
        abortedAny = true;
      }
      this.inflightControllers.delete(key);
    }
    const pending = liveControlFleetRegistry.getState().pendingFleetConfirmation;
    if (pending && pending.frozenTargets.some((t) => t.hostKey === key)) {
      liveControlFleetRegistry.patchState({ pendingFleetConfirmation: null });
    }
    liveControlFleetRegistry.setTargetHighlight(key, 'idle');
    if (abortedAny || target) {
      liveControlFleetRegistry.appendActionLog({
        tool: 'human_preempt',
        targetId: key,
        summaryKey: 'live_control.log_human_preempt',
        summaryParams: { target: target?.displayName ?? key },
        ok: true,
      });
      this.onPreempt?.(target, key);
    }
    return abortedAny;
  }

  async stopActions(targetId?: string, opts?: { recordLog?: boolean }): Promise<void> {
    const recordLog = opts?.recordLog !== false;
    if (targetId) {
      const target = liveControlFleetRegistry.getRegisteredTarget(targetId);
      const key = target?.hostKey ?? targetId;
      this.targetCancelEpochs.set(key, this.getTargetEpoch(key) + 1);
      const set = this.inflightControllers.get(key);
      if (set) {
        for (const controller of set) controller.abort('stop_actions');
        this.inflightControllers.delete(key);
      }
      liveControlFleetRegistry.setTargetHighlight(key, 'idle');
      const pending = liveControlFleetRegistry.getState().pendingFleetConfirmation;
      if (pending && pending.frozenTargets.some((t) => t.hostKey === key)) {
        liveControlFleetRegistry.patchState({ pendingFleetConfirmation: null });
      }
      if (recordLog) {
        liveControlFleetRegistry.appendActionLog({
          tool: LIVE_CONTROL_TOOLS.STOP_ACTIONS,
          targetId: key,
          summaryKey: 'live_control.log_stop_target',
          summaryParams: { target: target?.displayName ?? key },
          ok: true,
        });
      }
      return;
    }

    this.globalCancelEpoch += 1;
    for (const jobController of this.activeJobControllers) {
      jobController.abort('stop_actions');
    }
    this.activeJobControllers.clear();
    for (const [key, set] of this.inflightControllers.entries()) {
      for (const controller of set) controller.abort('stop_actions');
      liveControlFleetRegistry.setTargetHighlight(key, 'idle');
    }
    this.inflightControllers.clear();
    liveControlFleetRegistry.patchState({ pendingFleetConfirmation: null });
    if (recordLog) {
      liveControlFleetRegistry.appendActionLog({
        tool: LIVE_CONTROL_TOOLS.STOP_ACTIONS,
        summaryKey: 'live_control.log_stop_all',
        ok: true,
      });
    }
  }

  private resolveSingleTarget(targetRef?: string): RegisteredLiveTarget | null {
    if (typeof targetRef === 'string' && targetRef.trim()) {
      return liveControlFleetRegistry.getRegisteredTarget(targetRef) ?? null;
    }
    const state = liveControlFleetRegistry.getState();
    if (state.viewMode === 'local') {
      return liveControlFleetRegistry.getLocalTarget();
    }
    if (state.focusedTargetId) {
      const focused = liveControlFleetRegistry.getRegisteredTarget(state.focusedTargetId);
      if (focused) return focused;
    }
    return liveControlFleetRegistry.getAllRegisteredTargets().find((t) => t.online)
      ?? liveControlFleetRegistry.getLocalTarget();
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

  private async resolveUiTreeAction(
    target: RegisteredLiveTarget,
    payload: LiveControlActionPayload & { action: 'click' | 'double_click' | 'right_click' | 'scroll' },
    signal: AbortSignal,
  ): Promise<{ tool: ComputerUseToolName; args: Record<string, unknown> } | { error: string }> {
    const rcuTargetId = target.serverId || target.nodeId || target.hostKey;
    const treeEnv = await this.invokeComputerUseFn(
      rcuTargetId,
      { tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL, arguments: { maxNodes: 200 } },
      { signal, accountUserId: target.accountUserId },
    );
    if (treeEnv.outcome !== 'completed' || treeEnv.result?.ok !== true) {
      return { error: treeEnv.result?.error || treeEnv.reason || 'ui_tree_unavailable' };
    }
    const elements = parseAccessibilityTreeContent(treeEnv.result.content ?? []);
    if (elements.length === 0) {
      return { error: 'ui_tree_empty' };
    }
    const resolved = resolveUiTreeElement(elements, {
      elementId: payload.element_id,
      targetText: payload.target_text,
    });
    if (resolved.ambiguous) {
      return { error: 'ui_element_ambiguous' };
    }
    const matched = resolved.element;
    if (!matched) {
      return { error: 'ui_element_not_found' };
    }
    const center = uiTreeElementCenter(matched);
    if (!center) {
      return { error: 'ui_element_missing_bounds' };
    }
    if (payload.action === 'scroll') {
      return {
        tool: 'scroll',
        args: {
          x: center.x,
          y: center.y,
          screen: true,
          delta_x: typeof payload.delta_x === 'number' && Number.isFinite(payload.delta_x) ? payload.delta_x : 0,
          delta_y: typeof payload.delta_y === 'number' && Number.isFinite(payload.delta_y) ? payload.delta_y : 0,
        },
      };
    }
    return {
      tool: payload.action,
      args: { x: center.x, y: center.y, screen: true },
    };
  }

  private async dispatchSingleAction(
    target: RegisteredLiveTarget,
    payload: LiveControlActionPayload,
    scope: CancelScope,
  ): Promise<LiveControlExecutionResult> {
    const started = Date.now();
    if (this.isCancelled(scope, target.hostKey)) {
      return { ok: false, targetId: target.hostKey, error: 'cancelled_before_dispatch', durationMs: 0 };
    }
    if (!isViewAllowedForPayloads([payload])) {
      return { ok: false, targetId: target.hostKey, error: 'wall_grid_coordinates_forbidden', durationMs: 0 };
    }
    if (!target.online) {
      return { ok: false, targetId: target.hostKey, error: 'target_offline', durationMs: 0 };
    }
    if (!target.canExecute) {
      return { ok: false, targetId: target.hostKey, error: 'execute_not_permitted', durationMs: 0 };
    }

    if (
      payloadRequestsUiTree(payload)
      && (payload.action === 'click' || payload.action === 'double_click' || payload.action === 'right_click' || payload.action === 'scroll')
    ) {
      const uiPayload = payload as LiveControlActionPayload & { action: 'click' | 'double_click' | 'right_click' | 'scroll' };
      const controller = this.registerController(target.hostKey);
      liveControlFleetRegistry.setTargetHighlight(target.hostKey, 'acting');
      try {
        const mappedUi = await this.resolveUiTreeAction(target, uiPayload, controller.signal);
        if (controller.signal.aborted || this.isCancelled(scope, target.hostKey)) {
          return { ok: false, targetId: target.hostKey, error: 'aborted', durationMs: Date.now() - started };
        }
        if ('error' in mappedUi) {
          return { ok: false, targetId: target.hostKey, error: mappedUi.error, durationMs: Date.now() - started };
        }
        if (!isViewAllowedForPayloads([payload])) {
          return { ok: false, targetId: target.hostKey, error: 'wall_grid_coordinates_forbidden', durationMs: Date.now() - started };
        }
        const rcuTargetId = target.serverId || target.nodeId || target.hostKey;
        const env = await this.invokeComputerUseFn(
          rcuTargetId,
          { tool: mappedUi.tool, arguments: mappedUi.args },
          { signal: controller.signal, accountUserId: target.accountUserId },
        );
        if (env.outcome === 'completed' && env.result?.ok === true) {
          return { ok: true, targetId: target.hostKey, durationMs: Date.now() - started };
        }
        return {
          ok: false,
          targetId: target.hostKey,
          error: env.result?.error || env.reason || env.outcome,
          durationMs: Date.now() - started,
        };
      } catch (err) {
        if (controller.signal.aborted || this.isCancelled(scope, target.hostKey)) {
          return { ok: false, targetId: target.hostKey, error: 'aborted', durationMs: Date.now() - started };
        }
        return {
          ok: false,
          targetId: target.hostKey,
          error: err instanceof Error ? err.message : 'execution_failed',
          durationMs: Date.now() - started,
        };
      } finally {
        this.unregisterController(target.hostKey, controller);
        if (!this.isCancelled(scope, target.hostKey)) {
          const isFocused = liveControlFleetRegistry.getState().focusedTargetId === target.hostKey
            && liveControlFleetRegistry.getState().viewMode !== 'wall_grid';
          liveControlFleetRegistry.setTargetHighlight(target.hostKey, isFocused ? 'viewing' : 'idle');
        }
      }
    }

    const physicalSize = this.visionRouter.getPhysicalDimensions(target.hostKey);
    const mapped = toRcuToolAndArgs(payload, physicalSize);
    if ('error' in mapped) {
      if (
        mapped.error === 'unknown_physical_resolution'
        && !this.isCancelled(scope, target.hostKey)
        && isViewAllowedForPayloads([payload])
        && tryWebRtcNormalizedFallback(target, payload)
      ) {
        return { ok: true, targetId: target.hostKey, durationMs: Date.now() - started };
      }
      return { ok: false, targetId: target.hostKey, error: mapped.error, durationMs: 0 };
    }

    if (this.isCancelled(scope, target.hostKey)) {
      return { ok: false, targetId: target.hostKey, error: 'cancelled_before_dispatch', durationMs: 0 };
    }
    if (!isViewAllowedForPayloads([payload])) {
      return { ok: false, targetId: target.hostKey, error: 'wall_grid_coordinates_forbidden', durationMs: 0 };
    }

    const controller = this.registerController(target.hostKey);
    liveControlFleetRegistry.setTargetHighlight(target.hostKey, 'acting');
    try {
      const rcuTargetId = target.serverId || target.nodeId || target.hostKey;
      const env = await this.invokeComputerUseFn(
        rcuTargetId,
        { tool: mapped.tool, arguments: mapped.args },
        { signal: controller.signal, accountUserId: target.accountUserId },
      );
      if (env.outcome === 'completed' && env.result?.ok === true) {
        return { ok: true, targetId: target.hostKey, durationMs: Date.now() - started };
      }
      if (
        isSafeToFallbackFromRcu(env)
        && !controller.signal.aborted
        && !this.isCancelled(scope, target.hostKey)
        && isViewAllowedForPayloads([payload])
        && tryWebRtcNormalizedFallback(target, payload)
      ) {
        return { ok: true, targetId: target.hostKey, durationMs: Date.now() - started };
      }
      return {
        ok: false,
        targetId: target.hostKey,
        error: env.result?.error || env.reason || env.outcome,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      if (controller.signal.aborted || this.isCancelled(scope, target.hostKey)) {
        return { ok: false, targetId: target.hostKey, error: 'aborted', durationMs: Date.now() - started };
      }
      return {
        ok: false,
        targetId: target.hostKey,
        error: err instanceof Error ? err.message : 'execution_failed',
        durationMs: Date.now() - started,
      };
    } finally {
      this.unregisterController(target.hostKey, controller);
      if (!this.isCancelled(scope, target.hostKey)) {
        const isFocused = liveControlFleetRegistry.getState().focusedTargetId === target.hostKey
          && liveControlFleetRegistry.getState().viewMode !== 'wall_grid';
        liveControlFleetRegistry.setTargetHighlight(target.hostKey, isFocused ? 'viewing' : 'idle');
      }
    }
  }

  private async dispatchBatchSteps(
    target: RegisteredLiveTarget,
    steps: LiveControlActionPayload[],
    scope: CancelScope,
  ): Promise<LiveControlExecutionResult> {
    const started = Date.now();
    if (this.isCancelled(scope, target.hostKey)) {
      return { ok: false, targetId: target.hostKey, error: 'cancelled_before_dispatch', durationMs: 0 };
    }
    if (!isViewAllowedForPayloads(steps)) {
      return { ok: false, targetId: target.hostKey, error: 'wall_grid_coordinates_forbidden', durationMs: 0 };
    }
    if (!target.online) {
      return { ok: false, targetId: target.hostKey, error: 'target_offline', durationMs: 0 };
    }
    if (!target.canExecute) {
      return { ok: false, targetId: target.hostKey, error: 'execute_not_permitted', durationMs: 0 };
    }

    const physicalSize = this.visionRouter.getPhysicalDimensions(target.hostKey);
    const mappedSteps: Array<{ tool: ComputerUseToolName; arguments: Record<string, unknown> }> = [];
    for (const step of steps) {
      const mapped = toRcuToolAndArgs(step, physicalSize);
      if ('error' in mapped) {
        return { ok: false, targetId: target.hostKey, error: mapped.error, durationMs: 0 };
      }
      mappedSteps.push({ tool: mapped.tool, arguments: mapped.args });
    }

    if (this.isCancelled(scope, target.hostKey)) {
      return { ok: false, targetId: target.hostKey, error: 'cancelled_before_dispatch', durationMs: 0 };
    }
    if (!isViewAllowedForPayloads(steps)) {
      return { ok: false, targetId: target.hostKey, error: 'wall_grid_coordinates_forbidden', durationMs: 0 };
    }

    const controller = this.registerController(target.hostKey);
    liveControlFleetRegistry.setTargetHighlight(target.hostKey, 'acting');
    try {
      const rcuTargetId = target.serverId || target.nodeId || target.hostKey;
      const env = await this.invokeComputerUseFn(
        rcuTargetId,
        { tool: 'action_batch', arguments: { steps: mappedSteps } },
        { signal: controller.signal, accountUserId: target.accountUserId },
      );
      const ok = env.outcome === 'completed' && env.result?.ok === true;
      return {
        ok,
        targetId: target.hostKey,
        ...(ok ? {} : { error: env.result?.error || env.reason || env.outcome }),
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        targetId: target.hostKey,
        error: controller.signal.aborted || this.isCancelled(scope, target.hostKey)
          ? 'aborted'
          : (err instanceof Error ? err.message : 'execution_failed'),
        durationMs: Date.now() - started,
      };
    } finally {
      this.unregisterController(target.hostKey, controller);
      if (!this.isCancelled(scope, target.hostKey)) {
        const isFocused = liveControlFleetRegistry.getState().focusedTargetId === target.hostKey
          && liveControlFleetRegistry.getState().viewMode !== 'wall_grid';
        liveControlFleetRegistry.setTargetHighlight(target.hostKey, isFocused ? 'viewing' : 'idle');
      }
    }
  }

  private async runFleetWithScope(
    targets: readonly RegisteredLiveTarget[],
    payloads: LiveControlActionPayload[],
    hasBatch: boolean,
  ): Promise<{ ok: boolean; succeeded: number; failed: number; results: LiveControlExecutionResult[] }> {
    const scope = this.createCancelScope(targets);
    const results = new Array<LiveControlExecutionResult>(targets.length);
    let nextIdx = 0;
    const workers = Math.max(1, Math.min(this.fleetConcurrency, targets.length));

    try {
      await Promise.all(Array.from({ length: workers }, async () => {
        while (nextIdx < targets.length) {
          const idx = nextIdx;
          nextIdx += 1;
          const target = targets[idx]!;
          if (this.isCancelled(scope, target.hostKey)) {
            results[idx] = {
              ok: false,
              targetId: target.hostKey,
              error: 'cancelled_before_dispatch',
              durationMs: 0,
            };
            continue;
          }
          if (!isViewAllowedForPayloads(payloads)) {
            results[idx] = {
              ok: false,
              targetId: target.hostKey,
              error: 'wall_grid_coordinates_forbidden',
              durationMs: 0,
            };
            continue;
          }
          results[idx] = hasBatch
            ? await this.dispatchBatchSteps(target, payloads, scope)
            : await this.dispatchSingleAction(target, payloads[0]!, scope);
        }
      }));
    } finally {
      this.releaseCancelScope(scope);
    }

    const succeeded = results.filter((r) => r.ok).length;
    const failed = results.length - succeeded;
    if (this.isSessionAlive(scope)) {
      liveControlFleetRegistry.appendActionLog({
        tool: LIVE_CONTROL_TOOLS.OPERATE_FLEET,
        summaryKey: 'live_control.log_fleet_result',
        summaryParams: {
          ...(hasBatch
            ? { actionKind: 'batch', batchCount: payloads.length }
            : actionI18nParams(payloads[0]!)),
          succeeded,
          total: results.length,
        },
        ok: failed === 0,
      });
    }
    return { ok: failed === 0, succeeded, failed, results };
  }

  async confirmPendingFleetAction(): Promise<unknown> {
    const pending = liveControlFleetRegistry.getState().pendingFleetConfirmation;
    if (!pending) return { ok: false, error: 'no_pending_confirmation' };
    liveControlFleetRegistry.patchState({ pendingFleetConfirmation: null });

    const args = pending.toolArgs;
    const hasBatch = Array.isArray(args.batch_steps) && args.batch_steps.length > 0;
    const payloads: LiveControlActionPayload[] = hasBatch
      ? (args.batch_steps as unknown[]).filter(isPlainRecord).map((s) => s as unknown as LiveControlActionPayload).filter((s) => isLiveControlAction(s.action))
      : [args as unknown as LiveControlActionPayload];

    // Re-check viewMode right at confirmation execution time!
    if (!isViewAllowedForPayloads(payloads)) {
      return { ok: false, error: 'wall_grid_coordinates_forbidden' };
    }

    const resolvedTargets: RegisteredLiveTarget[] = [];
    const missingResults: LiveControlExecutionResult[] = [];
    for (const frozen of pending.frozenTargets) {
      const current = liveControlFleetRegistry.getRegisteredTarget(frozen.hostKey);
      if (
        !current
        || !current.online
        || current.serverId !== frozen.serverId
        || (current.accountUserId ?? null) !== (frozen.accountUserId ?? null)
      ) {
        missingResults.push({
          ok: false,
          targetId: frozen.hostKey,
          error: 'target_changed_or_offline',
          durationMs: 0,
        });
        continue;
      }
      resolvedTargets.push(current);
    }

    if (resolvedTargets.length === 0) {
      return { ok: false, succeeded: 0, failed: missingResults.length, results: missingResults };
    }
    const execRes = await this.runFleetWithScope(resolvedTargets, payloads, hasBatch);
    const allResults = [...execRes.results, ...missingResults];
    const succeeded = allResults.filter((r) => r.ok).length;
    const failed = allResults.length - succeeded;
    return { ok: failed === 0, succeeded, failed, results: allResults };
  }

  rejectPendingFleetAction(): void {
    const pending = liveControlFleetRegistry.getState().pendingFleetConfirmation;
    if (!pending) return;
    liveControlFleetRegistry.patchState({ pendingFleetConfirmation: null });
    liveControlFleetRegistry.appendActionLog({
      tool: LIVE_CONTROL_TOOLS.OPERATE_FLEET,
      summaryKey: 'live_control.log_fleet_rejected',
      summaryParams: { targets: pending.frozenTargets.map((t) => t.displayName).join(', ') },
      ok: false,
    });
  }

  private async executeFleet(args: Record<string, unknown>): Promise<unknown> {
    const targets = this.resolveFleetTargets(args.targets);
    if (targets.length === 0) {
      return { ok: false, error: 'no_matching_targets', results: [] };
    }

    // Enforce mutual exclusion by field presence before validating values so
    // contradictory payloads like { action: 'press_key', batch_steps: [] } fail closed.
    const hasActionProp = Object.prototype.hasOwnProperty.call(args, 'action') && args.action !== undefined;
    const hasBatchProp = Object.prototype.hasOwnProperty.call(args, 'batch_steps') && args.batch_steps !== undefined;
    if ((hasBatchProp && hasActionProp) || (!hasBatchProp && !hasActionProp)) {
      return { ok: false, error: 'specify_either_action_or_batch_steps' };
    }

    const hasBatch = hasBatchProp;
    let payloads: LiveControlActionPayload[];
    if (hasBatch) {
      if (!Array.isArray(args.batch_steps) || args.batch_steps.length === 0) {
        return { ok: false, error: 'invalid_fleet_action' };
      }
      const validated: LiveControlActionPayload[] = [];
      for (const step of args.batch_steps) {
        if (!isPlainRecord(step) || !isLiveControlAction(step.action)) {
          return { ok: false, error: 'invalid_fleet_action' };
        }
        validated.push(step as unknown as LiveControlActionPayload);
      }
      payloads = validated;
    } else {
      if (!isLiveControlAction(args.action)) {
        return { ok: false, error: 'invalid_fleet_action' };
      }
      payloads = [args as unknown as LiveControlActionPayload];
    }

    if (!isViewAllowedForPayloads(payloads)) {
      return {
        ok: false,
        error: 'wall_grid_coordinates_forbidden',
        message: 'Cannot execute coordinate actions while viewing wall_grid. Call switch_view("single", target) first.',
      };
    }

    const uiState = liveControlFleetRegistry.getState();
    if (uiState.confirmFleetBroadcast && targets.length > 1) {
      const frozenTargets = targets.map(freezeTarget);
      const token = randomConfirmToken();
      const frozenArgs: Record<string, unknown> = JSON.parse(JSON.stringify(args));
      delete frozenArgs.confirm_token;
      const actionParams = hasBatch
        ? { actionKind: 'batch', batchCount: payloads.length }
        : actionI18nParams(payloads[0]!);
      liveControlFleetRegistry.patchState({
        pendingFleetConfirmation: {
          token,
          actionSummaryKey: 'live_control.fleet_confirm_summary',
          actionSummaryParams: {
            ...actionParams,
            count: frozenTargets.length,
            targets: frozenTargets.map((t) => t.displayName).join(', '),
          },
          frozenTargets,
          toolArgs: frozenArgs,
          createdAt: Date.now(),
        },
      });
      return {
        ok: false,
        confirmationRequired: true,
        targetCount: frozenTargets.length,
        targets: frozenTargets.map((t) => ({ id: t.hostKey, name: t.displayName })),
        message: `User confirmation required before running on ${frozenTargets.length} machines.`,
      };
    }

    return this.runFleetWithScope(targets, payloads, hasBatch);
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
        if (!switched.ok) return switched;
        liveControlFleetRegistry.appendActionLog({
          tool,
          targetId: switched.focusedTargetId ?? undefined,
          summaryKey: 'live_control.log_switch_view',
          summaryParams: {
            mode: switched.mode,
            target: switched.focusedTargetId ?? '',
          },
          ok: true,
        });
        return switched;
      }
      case LIVE_CONTROL_TOOLS.INSPECT_SCREEN: {
        const targetRef = typeof args.target === 'string' ? args.target : undefined;
        const includeImage = args.include_image !== false;
        const includeUiTree = args.include_ui_tree === true;
        const frame = await this.visionRouter.captureFrame(targetRef, { maxWidth: 1_280, quality: 0.8 });
        if (!frame) {
          return { ok: false, error: 'screen_unavailable' };
        }
        const physical = frame.targetId !== 'wall_grid'
          ? this.visionRouter.getPhysicalDimensions(frame.targetId)
          : null;
        let uiTree: { ok: boolean; elements?: unknown[]; error?: string } | undefined;
        if (includeUiTree && frame.targetId !== 'wall_grid') {
          const target = this.resolveSingleTarget(targetRef ?? frame.targetId);
          if (!target) {
            uiTree = { ok: false, error: 'target_not_found' };
          } else {
            try {
              const rcuTargetId = target.serverId || target.nodeId || target.hostKey;
              const treeEnv = await this.invokeComputerUseFn(
                rcuTargetId,
                { tool: COMPUTER_USE_ACCESSIBILITY_TREE_TOOL, arguments: { maxNodes: 200 } },
                { accountUserId: target.accountUserId },
              );
              if (treeEnv.outcome === 'completed' && treeEnv.result?.ok === true) {
                const parsed = parseAccessibilityTreeContent(treeEnv.result.content ?? []);
                uiTree = parsed.length > 0
                  ? { ok: true, elements: compactUiTreeElements(parsed) }
                  : { ok: false, error: 'ui_tree_empty' };
              } else {
                uiTree = { ok: false, error: treeEnv.result?.error || treeEnv.reason || 'ui_tree_unavailable' };
              }
            } catch (err) {
              uiTree = { ok: false, error: err instanceof Error ? err.message : 'ui_tree_unavailable' };
            }
          }
        }
        return {
          ok: true,
          targetId: frame.targetId,
          width: frame.width,
          height: frame.height,
          ...(physical ? { physicalWidth: physical.width, physicalHeight: physical.height } : {}),
          capturedAt: frame.capturedAt,
          ...(includeImage ? { image: frame } : {}),
          ...(uiTree ? { uiTree } : {}),
        };
      }
      case LIVE_CONTROL_TOOLS.OPERATE_MACHINE: {
        if (!isLiveControlAction(args.action)) {
          return { ok: false, error: 'invalid_action' };
        }
        const payload = args as unknown as LiveControlActionPayload;
        if (!isViewAllowedForPayloads([payload])) {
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
        const scope = this.createCancelScope([target]);
        let result: LiveControlExecutionResult;
        try {
          result = await this.dispatchSingleAction(target, payload, scope);
        } finally {
          this.releaseCancelScope(scope);
        }
        if (!this.isCancelled(scope, target.hostKey)) {
          liveControlFleetRegistry.appendActionLog({
            tool,
            targetId: target.hostKey,
            summaryKey: result.ok ? 'live_control.log_action_ok' : 'live_control.log_action_fail',
            summaryParams: {
              ...actionI18nParams(payload),
              target: target.displayName,
              error: result.error ?? '',
            },
            ok: result.ok,
            durationMs: result.durationMs,
          });
        }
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
      case LIVE_CONTROL_TOOLS.DISPATCH_TO_BRAIN: {
        if (!this.brainHandlers) return { ok: false, error: 'brain_bridge_unavailable' };
        const res = this.brainHandlers.dispatchToBrain(args);
        liveControlFleetRegistry.appendActionLog({
          tool,
          summaryKey: res.ok ? 'live_control.log_brain_dispatch' : 'live_control.log_action_fail',
          summaryParams: {
            target: String(res.sessionName ?? ''),
            error: String(res.error ?? ''),
            actionKind: 'dispatch_to_brain',
            detail: String(res.taskRef ?? ''),
          },
          ok: res.ok === true,
        });
        return res;
      }
      case LIVE_CONTROL_TOOLS.QUERY_TASK_STATUS: {
        if (!this.brainHandlers) return { ok: false, error: 'brain_bridge_unavailable' };
        return this.brainHandlers.queryTaskStatus(args);
      }
      case LIVE_CONTROL_TOOLS.STOP_TASK: {
        if (!this.brainHandlers) return { ok: false, error: 'brain_bridge_unavailable' };
        const res = this.brainHandlers.stopTask(args);
        liveControlFleetRegistry.appendActionLog({
          tool,
          summaryKey: res.ok ? 'live_control.log_brain_stop' : 'live_control.log_action_fail',
          summaryParams: {
            target: String(res.sessionName ?? ''),
            error: String(res.error ?? ''),
            actionKind: 'stop_task',
            detail: String(res.taskRef ?? ''),
          },
          ok: res.ok === true,
        });
        return res;
      }
      case LIVE_CONTROL_TOOLS.GET_SESSION_HISTORY: {
        if (!this.brainHandlers?.getSessionHistory) {
          return { ok: false, error: 'session_history_unavailable' };
        }
        return this.brainHandlers.getSessionHistory(args);
      }
    }
  }
}
