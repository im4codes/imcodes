import type { ControlledNodeTargetGroupRolloutStatus } from './api.js';

export const CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_EVENT = 'controlled-node-target-group-rollout-changed';

export type ControlledNodeTargetGroupRolloutUpdate = Pick<
  ControlledNodeTargetGroupRolloutStatus,
  'targetGroupRedeemReady' | 'effectiveReady' | 'updatedAt' | 'activeGroupedTickets'
>;

let rolloutMutationQueue: Promise<unknown> = Promise.resolve();

/**
 * Serialize UI rollout mutations so concurrent clicks across AdminPage and
 * ControlledNodesPanel cannot settle out of order and overwrite each other.
 */
export function runSerializedRolloutMutation<T>(fn: () => Promise<T>): Promise<T> {
  const run = rolloutMutationQueue.then(fn, fn);
  rolloutMutationQueue = run.catch(() => undefined);
  return run;
}

export function notifyControlledNodeTargetGroupRolloutChanged(
  status: ControlledNodeTargetGroupRolloutUpdate,
): void {
  if (typeof window === 'undefined') return;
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
