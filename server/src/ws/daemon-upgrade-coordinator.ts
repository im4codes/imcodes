import { randomUUID } from 'node:crypto';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import {
  DAEMON_UPGRADE_DELIVERY_STATUS,
  DAEMON_UPGRADE_FORCE_FIELD,
  DAEMON_UPGRADE_SOURCE,
  normalizeDaemonUpgradeTargetVersion,
  shouldSendDaemonUpgradeTargetVersion,
  type DaemonUpgradeSource,
  type DaemonUpgradeDeliveryStatus,
  type DaemonUpgradeStatusSnapshot,
} from '../../../shared/daemon-upgrade.js';
import {
  daemonUpgradePublicationGate,
  type DaemonUpgradePublicationGate,
} from './daemon-upgrade-publication-gate.js';

export type UpgradeLifecycleState =
  | 'pending_offline'
  | 'pending_publication'
  | 'sent'
  | 'terminal_blocked'
  | 'superseded';

interface UpgradeState {
  upgradeId: string;
  targetVersion: string;
  source: DaemonUpgradeSource;
  /** Operator-confirmed forced upgrade; only ever true for a manual lifecycle. */
  force: boolean;
  status: UpgradeLifecycleState;
  createdAt: number;
  updatedAt: number;
  lastSentAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  publicationResumeInput: RequestDaemonUpgradeInput | null;
  publicationCallbackRegistered: boolean;
}

export interface DaemonUpgradeLifecycleSnapshot {
  upgradeId: string;
  targetVersion: string;
  source: DaemonUpgradeSource;
  status: UpgradeLifecycleState;
  lastSentAt: number | null;
}

export interface RequestDaemonUpgradeInput {
  targetVersion?: unknown;
  source: DaemonUpgradeSource;
  /** Forced manual upgrade (the confirmation dialog path); ignored for auto/replay. */
  force?: boolean;
  /** Controlled nodes consume image-embedded native artifacts, not npm. */
  skipPublicationGate?: boolean;
  isDaemonReady: (context?: { force?: boolean }) => boolean;
  isStillCurrent?: () => boolean;
  send: (message: Record<string, unknown>) => void;
  now?: number;
}

export interface RequestDaemonUpgradeResult {
  ok: boolean;
  upgradeId?: string;
  targetVersion?: string;
  deliveryStatus: DaemonUpgradeDeliveryStatus;
  nextAttemptAt?: string;
  reason?: string;
}

export class DaemonUpgradeCoordinator {
  private current: UpgradeState | null = null;

  constructor(private readonly publicationGate: DaemonUpgradePublicationGate = daemonUpgradePublicationGate) {}

  /** Read-only state for authenticated status consumers; timers/callbacks never escape. */
  snapshot(): DaemonUpgradeStatusSnapshot | null {
    const state = this.current;
    if (!state) return null;
    return {
      upgradeId: state.upgradeId,
      targetVersion: state.targetVersion,
      source: state.source,
      status: state.status,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      lastSentAt: state.lastSentAt,
    };
  }

  /** The operator's latest manual request decides force; a promoted auto/replay request keeps it. */
  private applyForce(state: UpgradeState, input: RequestDaemonUpgradeInput): void {
    if (input.source === DAEMON_UPGRADE_SOURCE.MANUAL) state.force = input.force === true;
    else if (state.source !== DAEMON_UPGRADE_SOURCE.MANUAL) state.force = false;
  }

  /**
   * The daemon answered a delivered command with a block receipt and will not
   * act on it. Forget that delivery so the next request starts a fresh
   * lifecycle (a later manual click must not be answered `already_in_progress`
   * for a command the daemon already refused). No-op unless the lifecycle is
   * `sent`.
   */
  releaseSentLifecycle(now = Date.now()): boolean {
    if (this.current?.status !== 'sent') return false;
    this.supersedeCurrent(now);
    return true;
  }

  /** Keep a sent lifecycle pending after a transient node-side safety gate. */
  deferAfterTransientBlock(now = Date.now()): boolean {
    const state = this.current;
    if (!state || state.status === 'terminal_blocked' || state.status === 'superseded') return false;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.status = 'pending_offline';
    state.updatedAt = now;
    state.publicationResumeInput = null;
    state.publicationCallbackRegistered = false;
    return true;
  }

  request(input: RequestDaemonUpgradeInput): RequestDaemonUpgradeResult {
    let targetVersion: string;
    try {
      targetVersion = normalizeDaemonUpgradeTargetVersion(input.targetVersion);
    } catch {
      return {
        ok: false,
        deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.INVALID_TARGET,
        reason: 'invalid_target_version',
      };
    }

    const now = input.now ?? Date.now();
    let current = this.current?.targetVersion === targetVersion ? this.current : null;
    if (this.current && this.current.targetVersion !== targetVersion) {
      this.supersedeCurrent(now);
    }

    if (current?.status === 'terminal_blocked') {
      if (input.source !== 'manual') {
        return {
          ok: true,
          upgradeId: current.upgradeId,
          targetVersion,
          deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.BACKOFF,
          reason: 'terminal_install_failure',
        };
      }
      this.supersedeCurrent(now);
      current = null;
    }

    // A confirmed manual request outranks a server-driven attempt that is
    // already out (and a forced one outranks an unforced manual one): the
    // operator must never be answered "already in progress" for a command the
    // daemon is holding back or ignoring.
    if (
      input.source === DAEMON_UPGRADE_SOURCE.MANUAL
      && current?.status === 'sent'
      && (current.source !== DAEMON_UPGRADE_SOURCE.MANUAL || (input.force === true && !current.force))
    ) {
      this.supersedeCurrent(now);
      current = null;
    }

    // A user-issued manual request is authoritative over reconnect-driven
    // auto/replay traffic for the same target. In particular, an offline
    // manual request remains pending while auth is incomplete; the auth
    // version-mismatch probe must not silently demote it back to `auto`.
    const effectiveInput = current?.source === 'manual' && input.source !== 'manual'
      ? { ...input, source: 'manual' as const }
      : input;

    if (current?.status === 'pending_publication') {
      current.source = effectiveInput.source;
      this.applyForce(current, input);
      current.updatedAt = now;
      if (!effectiveInput.isDaemonReady({
        force: current.source === DAEMON_UPGRADE_SOURCE.MANUAL && current.force === true,
      })) {
        current.status = 'pending_offline';
        return {
          ok: true,
          upgradeId: current.upgradeId,
          targetVersion,
          deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_OFFLINE,
        };
      }
      const publication = this.ensureTargetPublished(current, effectiveInput, now);
      if (publication) return publication;
    } else if (current && current.status !== 'superseded' && current.status !== 'pending_offline') {
      // A pending_offline lifecycle is not "in progress": nothing is out. It is
      // sent below once the daemon is ready (the daemon may be ready right now,
      // e.g. after a gate receipt deferred an automatic attempt).
      return {
        ok: true,
        upgradeId: current.upgradeId,
        targetVersion,
        deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.ALREADY_IN_PROGRESS,
      };
    }

    const state = current ?? {
      upgradeId: randomUUID(),
      targetVersion,
      source: effectiveInput.source,
      force: false,
      status: 'pending_offline' as UpgradeLifecycleState,
      createdAt: now,
      updatedAt: now,
      lastSentAt: null,
      timer: null,
      publicationResumeInput: null,
      publicationCallbackRegistered: false,
    };
    state.source = effectiveInput.source;
    this.applyForce(state, input);
    state.updatedAt = now;
    this.current = state;

    if (!effectiveInput.isDaemonReady({
      force: state.source === DAEMON_UPGRADE_SOURCE.MANUAL && state.force === true,
    })) {
      state.status = 'pending_offline';
      return {
        ok: true,
        upgradeId: state.upgradeId,
        targetVersion,
        deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_OFFLINE,
      };
    }

    const publication = this.ensureTargetPublished(state, effectiveInput, now);
    if (publication) return publication;
    this.sendNow(state, effectiveInput, now);
    return {
      ok: true,
      upgradeId: state.upgradeId,
      targetVersion,
      deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.SENT,
    };
  }

  flushPending(input: Omit<RequestDaemonUpgradeInput, 'targetVersion' | 'source'>): RequestDaemonUpgradeResult | null {
    const state = this.current;
    if (!state || (state.status !== 'pending_offline' && state.status !== 'pending_publication')) return null;
    if (!input.isDaemonReady({
      force: state.source === DAEMON_UPGRADE_SOURCE.MANUAL && state.force === true,
    })) {
      return {
        ok: true,
        upgradeId: state.upgradeId,
        targetVersion: state.targetVersion,
        deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_OFFLINE,
      };
    }
    const requestInput = { ...input, targetVersion: state.targetVersion, source: state.source };
    const now = Date.now();
    const publication = this.ensureTargetPublished(state, requestInput, now);
    if (publication) return publication;
    this.sendNow(state, requestInput, now);
    return {
      ok: true,
      upgradeId: state.upgradeId,
      targetVersion: state.targetVersion,
      deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.SENT,
    };
  }

  /**
   * A legacy controlled node acknowledged an earlier upgrade but its detached
   * task failed before replacing the process, leaving a process-local latch set.
   * The Server is about to restart that exact node generation; keep the same
   * lifecycle pending and let the replacement generation retry immediately.
   */
  prepareRetryAfterDaemonRestart(now = Date.now()): boolean {
    const state = this.current;
    if (!state || state.status !== 'sent') return false;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.status = 'pending_offline';
    state.updatedAt = now;
    state.publicationResumeInput = null;
    state.publicationCallbackRegistered = false;
    return true;
  }

  /**
   * Get the lifecycle ready for a rescue restart of a legacy node that reported its
   * stale upgrade-in-progress latch (`already_in_progress`).
   *
   * The receipt itself already moved a delivered lifecycle to `pending_offline`
   * (a node-side gate is not a failure), so the precondition cannot be `sent` --
   * requiring it made the rescue restart unreachable for every latched node. What
   * matters is that nothing stays marked "out": a `sent` or `pending_publication`
   * lifecycle becomes `pending_offline` so the replacement generation is offered the
   * upgrade at once; `pending_offline` and "no lifecycle" need nothing (the
   * automatic trigger creates one on the replacement's authentication). Only a
   * terminally blocked target refuses: its own backoff owns the next attempt.
   */
  prepareForLatchRescueRestart(now = Date.now()): 'prepared' | 'blocked' {
    const state = this.current;
    if (!state) return 'prepared';
    if (state.status === 'terminal_blocked') return 'blocked';
    if (state.status === 'sent' || state.status === 'pending_publication') {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      state.status = 'pending_offline';
      state.updatedAt = now;
      state.publicationResumeInput = null;
      state.publicationCallbackRegistered = false;
    }
    return 'prepared';
  }

  /**
   * Cancel any pending send and keep the failed target terminally blocked.
   * Auto/replay requests for the same target remain blocked; an explicit manual
   * request or a different target version creates a fresh lifecycle.
   */
  blockTargetAfterTerminalFailure(targetVersion: unknown, now = Date.now()): boolean {
    let normalized: string;
    try {
      normalized = normalizeDaemonUpgradeTargetVersion(targetVersion);
    } catch {
      return false;
    }

    if (this.current && this.current.targetVersion !== normalized) {
      this.supersedeCurrent(now);
    }
    const state = this.current ?? {
      upgradeId: randomUUID(),
      targetVersion: normalized,
      source: DAEMON_UPGRADE_SOURCE.REPLAY,
      force: false,
      status: 'terminal_blocked' as UpgradeLifecycleState,
      createdAt: now,
      updatedAt: now,
      lastSentAt: null,
      timer: null,
      publicationResumeInput: null,
      publicationCallbackRegistered: false,
    };
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.status = 'terminal_blocked';
    state.updatedAt = now;
    state.publicationResumeInput = null;
    state.publicationCallbackRegistered = false;
    this.current = state;
    return true;
  }

  /**
   * End a terminal block so the same target can be offered again. Used only by
   * the bounded retry schedule; auto/replay requests are otherwise refused for
   * a blocked target so a failing install cannot become a restart loop.
   */
  releaseTerminalBlock(targetVersion: unknown, now = Date.now()): boolean {
    let normalized: string;
    try {
      normalized = normalizeDaemonUpgradeTargetVersion(targetVersion);
    } catch {
      return false;
    }
    if (this.current?.targetVersion !== normalized || this.current.status !== 'terminal_blocked') return false;
    this.supersedeCurrent(now);
    return true;
  }

  /** Read-only: the lifecycle for `targetVersion` is `sent` (delivered, completion unknown). */
  sentLifecycleFor(targetVersion: unknown): { lastSentAt: number | null } | null {
    let normalized: string;
    try {
      normalized = normalizeDaemonUpgradeTargetVersion(targetVersion);
    } catch {
      return null;
    }
    const state = this.current;
    return state && state.targetVersion === normalized && state.status === 'sent'
      ? { lastSentAt: state.lastSentAt }
      : null;
  }

  /**
   * A terminal failure belongs to the upgrade command that produced it.
   * If a newer manual lifecycle for the same target has a different id, the
   * old persisted failure was explicitly superseded and must not re-block it.
   */
  isTerminalFailureSupersededByManual(targetVersion: unknown, failureUpgradeId: unknown): boolean {
    let normalized: string;
    try {
      normalized = normalizeDaemonUpgradeTargetVersion(targetVersion);
    } catch {
      return false;
    }
    return Boolean(
      typeof failureUpgradeId === 'string'
      && failureUpgradeId.length > 0
      && this.current?.targetVersion === normalized
      && this.current.source === 'manual'
      && this.current.status !== 'terminal_blocked'
      && this.current.upgradeId !== failureUpgradeId,
    );
  }

  hasManualLifecycleForTarget(targetVersion: unknown): boolean {
    let normalized: string;
    try {
      normalized = normalizeDaemonUpgradeTargetVersion(targetVersion);
    } catch {
      return false;
    }
    return Boolean(
      this.current?.targetVersion === normalized
      && this.current.source === 'manual'
      && this.current.status !== 'terminal_blocked',
    );
  }

  clearIfTargetVersionMatches(
    targetVersion: string | null | undefined,
    options?: { migrationPending?: boolean },
  ): void {
    if (options?.migrationPending) return;
    let normalized: string | null = null;
    try {
      normalized = targetVersion ? normalizeDaemonUpgradeTargetVersion(targetVersion) : null;
    } catch {
      return;
    }
    if (normalized && this.current?.targetVersion === normalized) {
      this.clearCurrent();
    }
  }

  /** Clear any tracked upgrade lifecycle unconditionally (e.g. artifact removed/unbuilt). */
  clear(): void {
    this.clearCurrent();
  }

  parseQueuedUpgrade(raw: string): string | null {
    try {
      const parsed = JSON.parse(raw) as { type?: unknown; targetVersion?: unknown };
      if (parsed.type !== DAEMON_COMMAND_TYPES.DAEMON_UPGRADE) return null;
      return normalizeDaemonUpgradeTargetVersion(parsed.targetVersion);
    } catch {
      return null;
    }
  }

  private ensureTargetPublished(
    state: UpgradeState,
    input: RequestDaemonUpgradeInput,
    now: number,
  ): RequestDaemonUpgradeResult | null {
    if (input.skipPublicationGate) {
      state.publicationResumeInput = null;
      state.publicationCallbackRegistered = false;
      return null;
    }
    state.publicationResumeInput = input;
    const publication = this.publicationGate.ensurePublished(
      state.targetVersion,
      state.publicationCallbackRegistered
        ? undefined
        : () => {
          state.publicationCallbackRegistered = false;
          const resumeInput = state.publicationResumeInput;
          state.publicationResumeInput = null;
          if (resumeInput) this.resumeAfterPublication(state, resumeInput);
        },
    );
    if (publication.status === 'available') {
      state.publicationResumeInput = null;
      state.publicationCallbackRegistered = false;
      return null;
    }
    state.publicationCallbackRegistered = true;
    state.status = 'pending_publication';
    state.updatedAt = now;
    return {
      ok: true,
      upgradeId: state.upgradeId,
      targetVersion: state.targetVersion,
      deliveryStatus: DAEMON_UPGRADE_DELIVERY_STATUS.PENDING_PUBLICATION,
      ...(publication.nextProbeAt ? { nextAttemptAt: publication.nextProbeAt } : {}),
      ...(publication.reason ? { reason: publication.reason } : {}),
    };
  }

  private resumeAfterPublication(state: UpgradeState, input: RequestDaemonUpgradeInput): void {
    if (this.current !== state || state.status !== 'pending_publication') return;
    if (
      !input.isDaemonReady({
        force: state.source === DAEMON_UPGRADE_SOURCE.MANUAL && state.force === true,
      })
      || input.isStillCurrent?.() === false
    ) return;
    const now = Date.now();
    this.sendNow(state, input, now);
  }

  private sendNow(state: UpgradeState, input: RequestDaemonUpgradeInput, now: number): void {
    state.status = 'sent';
    state.lastSentAt = now;
    state.updatedAt = now;
    input.send(this.buildUpgradeMessage(state));
  }

  private buildUpgradeMessage(state: UpgradeState): Record<string, unknown> {
    return {
      type: DAEMON_COMMAND_TYPES.DAEMON_UPGRADE,
      upgradeId: state.upgradeId,
      source: state.source,
      ...(state.source === DAEMON_UPGRADE_SOURCE.MANUAL && state.force ? { [DAEMON_UPGRADE_FORCE_FIELD]: true } : {}),
      ...(shouldSendDaemonUpgradeTargetVersion(state.targetVersion) ? { targetVersion: state.targetVersion } : {}),
    };
  }

  private supersedeCurrent(now: number): void {
    if (!this.current) return;
    if (this.current.timer) clearTimeout(this.current.timer);
    this.current.status = 'superseded';
    this.current.updatedAt = now;
    this.current = null;
  }

  private clearCurrent(): void {
    if (this.current?.timer) clearTimeout(this.current.timer);
    this.current = null;
  }
}
