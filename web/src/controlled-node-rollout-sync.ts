import { getAuthIdentityEpoch, type ControlledNodeTargetGroupRolloutStatus } from './api.js';

export const CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_EVENT = 'controlled-node-target-group-rollout-changed';

export type ControlledNodeTargetGroupRolloutUpdate = Pick<
  ControlledNodeTargetGroupRolloutStatus,
  'targetGroupRedeemReady' | 'effectiveReady' | 'updatedAt' | 'activeGroupedTickets'
>;

export type RolloutMutationOutcome<T> =
  | { status: 'completed'; value: T; authEpoch: number }
  | { status: 'cancelled' | 'stale_identity' };

let rolloutMutationQueue: Promise<unknown> = Promise.resolve();

/**
 * Serialize UI rollout mutations scoped to the caller's auth identity epoch so
 * account/server switches cancel pending queued mutations before they execute
 * and drop stale completions that settled after an identity change.
 */
export function runSerializedRolloutMutation<T>(
  fn: () => Promise<T>,
  authEpochAtEnqueue = getAuthIdentityEpoch(),
): Promise<RolloutMutationOutcome<T>> {
  const run = rolloutMutationQueue.then(async (): Promise<RolloutMutationOutcome<T>> => {
    if (getAuthIdentityEpoch() !== authEpochAtEnqueue) {
      return { status: 'cancelled' };
    }
    const value = await fn();
    if (getAuthIdentityEpoch() !== authEpochAtEnqueue) {
      return { status: 'stale_identity' };
    }
    return { status: 'completed', value, authEpoch: authEpochAtEnqueue };
  });
  rolloutMutationQueue = run.catch(() => undefined);
  return run;
}

export function notifyControlledNodeTargetGroupRolloutChanged(
  status: ControlledNodeTargetGroupRolloutUpdate,
  expectedAuthEpoch?: number,
): void {
  if (typeof window === 'undefined') return;
  if (expectedAuthEpoch !== undefined && getAuthIdentityEpoch() !== expectedAuthEpoch) {
    return;
  }
  window.dispatchEvent(new CustomEvent<ControlledNodeTargetGroupRolloutUpdate>(
    CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_EVENT,
    { detail: status },
  ));
}

export function subscribeControlledNodeTargetGroupRolloutChanged(
  listener: (status: ControlledNodeTargetGroupRolloutUpdate) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<ControlledNodeTargetGroupRolloutUpdate>).detail;
    if (!detail || typeof detail.effectiveReady !== 'boolean') return;
    listener(detail);
  };
  window.addEventListener(CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_EVENT, handler);
  return () => window.removeEventListener(CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_EVENT, handler);
}
