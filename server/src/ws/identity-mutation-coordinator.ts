/**
 * Per-key serialization mutex and monotonic sequence state machine for
 * server-authoritative identity mutations (`user` per userId, canonical `project`
 * per `${userId}\0${scopeKey}`). Prevents concurrent writes/deletes and slow
 * post-commit broadcasts from publishing stale state out of order.
 */
export interface IdentityMutationState {
  nextOpSeq: number;
  latestValidOpSeq: number;
  committedStateSeq: number;
  publishAttemptSeq: number;
  latestSucceededPublishAttemptSeq: number;
  dbQueue: Promise<void>;
}

export class IdentityMutationCoordinator {
  private readonly states = new Map<string, IdentityMutationState>();

  getState(key: string): IdentityMutationState {
    let state = this.states.get(key);
    if (!state) {
      state = {
        nextOpSeq: 0,
        latestValidOpSeq: 0,
        committedStateSeq: 0,
        publishAttemptSeq: 0,
        latestSucceededPublishAttemptSeq: 0,
        dbQueue: Promise.resolve(),
      };
      this.states.set(key, state);
    }
    return state;
  }

  nextOpSeq(key: string): number {
    const state = this.getState(key);
    state.nextOpSeq += 1;
    return state.nextOpSeq;
  }

  isOpSuperseded(key: string, opSeq: number): boolean {
    return this.getState(key).latestValidOpSeq > opSeq;
  }

  getCommittedSeq(key: string): number {
    return this.getState(key).committedStateSeq;
  }

  markValidOp(key: string, opSeq: number): void {
    const state = this.getState(key);
    if (opSeq > state.latestValidOpSeq) {
      state.latestValidOpSeq = opSeq;
    }
  }

  commitMutation(key: string, opSeq: number): number {
    const state = this.getState(key);
    if (opSeq > state.latestValidOpSeq) {
      state.latestValidOpSeq = opSeq;
    }
    state.committedStateSeq += 1;
    return state.committedStateSeq;
  }

  async withDbMutation<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const state = this.getState(key);
    const prev = state.dbQueue;
    let release!: () => void;
    state.dbQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
