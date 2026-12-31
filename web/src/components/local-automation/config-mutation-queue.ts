import type { LocalAutomationConfig, LocalAutomationState } from '@shared/local-automation.js';

export interface SharedConfigMutationState {
  queue: Promise<void>;
  inFlightCount: number;
  mutationSeq: number;
  confirmedConfig: LocalAutomationConfig | null;
  proximityUnlockEnabled: boolean | null;
  lastState: LocalAutomationState | null;
}

const sharedConfigMutations = new WeakMap<object, SharedConfigMutationState>();

/**
 * Retrieve (or lazily initialize) the bridge-scoped serial mutation queue and
 * confirmed config snapshot so writes stay strictly ordered and consistent even
 * when `LocalAutomationPanel` unmounts and remounts across settings tab switches.
 */
export function getSharedConfigMutationState(bridge: object): SharedConfigMutationState {
  let entry = sharedConfigMutations.get(bridge);
  if (!entry) {
    entry = {
      queue: Promise.resolve(),
      inFlightCount: 0,
      mutationSeq: 0,
      confirmedConfig: null,
      proximityUnlockEnabled: null,
      lastState: null,
    };
    sharedConfigMutations.set(bridge, entry);
  }
  return entry;
}

/**
 * Serialize a config mutation strictly behind all prior queued mutations on the
 * same bridge instance, guaranteeing FIFO execution even after prior rejections.
 */
export function enqueueBridgeConfigMutation(
  bridge: object,
  task: (shared: SharedConfigMutationState) => Promise<void>,
): Promise<void> {
  const shared = getSharedConfigMutationState(bridge);
  shared.inFlightCount += 1;
  const run = async () => {
    try {
      await task(shared);
    } finally {
      shared.inFlightCount = Math.max(0, shared.inFlightCount - 1);
    }
  };
  const chained = shared.queue.then(run, run);
  shared.queue = chained;
  return chained;
}

/**
 * Merge independently owned fields (`bluetooth.enabled`, `bluetooth.requireDeviceUnlocked`,
 * `bluetooth.keepAwakeWhileNear`, `bluetooth.autoUnlockEnabled`, and `phoneKeywordRules`)
 * strictly from the latest confirmed config/state so a queued full Save or Bluetooth toggle
 * never clobbers a rule update or re-writes an unconfirmed optimistic checkbox override that
 * failed and rolled back.
 */
export function mergeConfirmedBluetoothFields(
  snapshotDraft: LocalAutomationConfig,
  shared: SharedConfigMutationState,
  fallbackConfirmedConfig: LocalAutomationConfig | null,
  fallbackProximityUnlockEnabled: boolean,
): LocalAutomationConfig {
  const confirmedBt =
    shared.confirmedConfig?.bluetooth
    ?? fallbackConfirmedConfig?.bluetooth
    ?? snapshotDraft.bluetooth;
  const confirmedRules =
    shared.confirmedConfig?.phoneKeywordRules
    ?? fallbackConfirmedConfig?.phoneKeywordRules
    ?? snapshotDraft.phoneKeywordRules;
  const confirmedAutoUnlock =
    shared.proximityUnlockEnabled ?? fallbackProximityUnlockEnabled;
  return {
    ...snapshotDraft,
    phoneKeywordRules: confirmedRules,
    bluetooth: {
      ...snapshotDraft.bluetooth,
      enabled: confirmedBt.enabled,
      requireDeviceUnlocked: confirmedBt.requireDeviceUnlocked,
      keepAwakeWhileNear: Boolean(confirmedBt.keepAwakeWhileNear),
      autoUnlockEnabled: confirmedAutoUnlock,
    },
  };
}

/**
 * Record a confirmed `LocalAutomationConfig` (and optional full state snapshot)
 * into the bridge-scoped mutation store so remounted panels see the latest values.
 */
export function recordConfirmedConfigMutation(
  shared: SharedConfigMutationState,
  confirmedConfig: LocalAutomationConfig,
  nextState?: LocalAutomationState,
): void {
  shared.mutationSeq += 1;
  shared.confirmedConfig = confirmedConfig;
  if (nextState) {
    shared.proximityUnlockEnabled = nextState.proximityUnlockEnabled;
    shared.lastState = nextState;
  }
}

/**
 * Record a confirmed `proximityUnlockEnabled` toggle into the bridge-scoped store.
 */
export function recordConfirmedProximityToggle(
  shared: SharedConfigMutationState,
  nextEnabled: boolean,
  nextState: LocalAutomationState | undefined,
  fallbackConfig: LocalAutomationConfig | null,
): { proximityUnlockEnabled: boolean; confirmedConfig: LocalAutomationConfig | null } {
  shared.mutationSeq += 1;
  const effectiveProx = nextState ? nextState.proximityUnlockEnabled : nextEnabled;
  shared.proximityUnlockEnabled = effectiveProx;
  if (nextState) {
    shared.confirmedConfig = nextState.config;
    shared.lastState = nextState;
    return { proximityUnlockEnabled: effectiveProx, confirmedConfig: nextState.config };
  }
  const baseCfg = shared.confirmedConfig ?? fallbackConfig;
  if (baseCfg) {
    const updatedCfg: LocalAutomationConfig = {
      ...baseCfg,
      bluetooth: { ...baseCfg.bluetooth, autoUnlockEnabled: effectiveProx },
    };
    shared.confirmedConfig = updatedCfg;
    return { proximityUnlockEnabled: effectiveProx, confirmedConfig: updatedCfg };
  }
  return { proximityUnlockEnabled: effectiveProx, confirmedConfig: null };
}

/**
 * Resolve an incoming state snapshot against the bridge-scoped mutation store so
 * stale `getState()` / `onChanged` payloads never overwrite newer confirmed values.
 */
export function resolveIncomingStateWithShared(
  shared: SharedConfigMutationState | null,
  next: LocalAutomationState,
  preserveSharedIfNewer?: boolean,
): { effectiveConfig: LocalAutomationConfig; effectiveProxEnabled: boolean } {
  const effectiveConfig = preserveSharedIfNewer && shared?.confirmedConfig
    ? shared.confirmedConfig
    : next.config;
  const effectiveProxEnabled =
    preserveSharedIfNewer
    && shared?.proximityUnlockEnabled !== null
    && shared?.proximityUnlockEnabled !== undefined
      ? shared.proximityUnlockEnabled
      : next.proximityUnlockEnabled;
  if (shared && !preserveSharedIfNewer) {
    shared.confirmedConfig = next.config;
    shared.proximityUnlockEnabled = next.proximityUnlockEnabled;
    shared.lastState = next;
  }
  return { effectiveConfig, effectiveProxEnabled };
}

/**
 * Apply the settled result of an in-flight bridge mutation queue after a panel remount.
 */
export function reconcileAfterSharedQueueDrain(
  shared: SharedConfigMutationState,
  callbacks: {
    applyState: (state: LocalAutomationState) => void;
    applyConfirmedConfig: (confirmed: LocalAutomationConfig, proxEnabled: boolean | null) => void;
  },
): void {
  if (shared.lastState) {
    callbacks.applyState(shared.lastState);
  } else if (shared.confirmedConfig) {
    callbacks.applyConfirmedConfig(shared.confirmedConfig, shared.proximityUnlockEnabled);
  }
}
