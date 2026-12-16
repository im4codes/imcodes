import { DAEMON_MSG } from './daemon-events.js';
import { REMOTE_DESKTOP_CAPABILITY, REMOTE_DESKTOP_SESSION_CAPABILITY } from './remote-desktop.js';

/** Capability advertised by runtimes that understand the operator refresh command. */
export const CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY = 'remote.desktop.worker.refresh.v1' as const;

/**
 * Shared predicate for whether a controlled node supports independent worker refresh:
 * requires `CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY` plus either Windows legacy/modern
 * `REMOTE_DESKTOP_CAPABILITY` or cross-platform `REMOTE_DESKTOP_SESSION_CAPABILITY`.
 */
export function supportsControlledNodeWorkerRefresh(
  capabilities: readonly unknown[] | undefined,
): boolean {
  if (!Array.isArray(capabilities) || capabilities.length === 0) return false;
  return capabilities.includes(CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY)
    && (capabilities.includes(REMOTE_DESKTOP_CAPABILITY)
      || capabilities.includes(REMOTE_DESKTOP_SESSION_CAPABILITY));
}

/** Server → controlled-node: request one independent worker refresh attempt. */
export const CONTROLLED_NODE_WORKER_REFRESH_MSG = {
  REQUEST: 'controlled_node.worker_refresh_request',
} as const;

/** Optional installed worker identity fields carried on controlled-node auth & heartbeat frames. */
export const CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS = {
  VERSION: 'remoteDesktopWorkerVersion',
  SHA256: 'remoteDesktopWorkerSha256',
} as const;

/** Known node-reported worker refresh reasons referenced by server convergence/backoff logic. */
export const CONTROLLED_NODE_WORKER_REFRESH_REASONS = {
  CURRENT: 'worker_current',
  BUSY: 'worker_busy',
} as const;

/** Minimum interval between per-node periodic worker target metadata checks on heartbeats. */
export const CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS = 60_000;

export const CONTROLLED_NODE_WORKER_REFRESH_PHASE = {
  STARTED: 'started',
  DEFERRED: 'deferred',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
} as const;

export type ControlledNodeWorkerRefreshPhase =
  (typeof CONTROLLED_NODE_WORKER_REFRESH_PHASE)[keyof typeof CONTROLLED_NODE_WORKER_REFRESH_PHASE];

export interface ControlledNodeWorkerRefreshStatusMessage {
  type: typeof DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS;
  attemptId: string;
  phase: ControlledNodeWorkerRefreshPhase;
  installedVersion?: string;
  targetVersion?: string;
  artifactSha256?: string;
  reason?: string;
  recordedAt: number;
}

export type ControlledNodeWorkerRefreshSummary = Omit<ControlledNodeWorkerRefreshStatusMessage, 'type'>;

function isTerminalWorkerRefreshPhase(phase: ControlledNodeWorkerRefreshPhase): boolean {
  return phase === CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED
    || phase === CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED
    || phase === CONTROLLED_NODE_WORKER_REFRESH_PHASE.DEFERRED;
}

/**
 * Select the fresher worker-refresh state by `recordedAt`. When timestamps tie,
 * terminal phases override `started`, and otherwise `candidate` wins.
 */
export function pickLatestControlledNodeWorkerRefresh<T extends ControlledNodeWorkerRefreshSummary>(
  current?: T | null,
  candidate?: T | null,
): T | undefined {
  if (!current) return candidate ?? undefined;
  if (!candidate) return current;
  if (candidate.recordedAt > current.recordedAt) return candidate;
  if (current.recordedAt > candidate.recordedAt) return current;
  if (isTerminalWorkerRefreshPhase(candidate.phase) && !isTerminalWorkerRefreshPhase(current.phase)) {
    return candidate;
  }
  if (isTerminalWorkerRefreshPhase(current.phase) && !isTerminalWorkerRefreshPhase(candidate.phase)) {
    return current;
  }
  return candidate;
}

const ATTEMPT_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const VERSION_RE = /^[0-9]+(?:\.[0-9]+){1,3}(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SHA256_ANY_CASE_RE = /^[0-9a-f]{64}$/i;
const PHASES = new Set<string>(Object.values(CONTROLLED_NODE_WORKER_REFRESH_PHASE));

/** Parse a validated worker version reported on auth/heartbeat frames, or null if absent/invalid. */
export function parseControlledNodeWorkerVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return VERSION_RE.test(trimmed) ? trimmed : null;
}

/** Parse a validated worker SHA-256 hex digest reported on auth/heartbeat frames, or null if absent/invalid. */
export function parseControlledNodeWorkerSha256(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SHA256_ANY_CASE_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function validateControlledNodeWorkerRefreshStatusMessage(
  value: unknown,
): { ok: true; value: ControlledNodeWorkerRefreshStatusMessage } | { ok: false } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  const record = value as Record<string, unknown>;
  if (record.type !== DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS
    || typeof record.attemptId !== 'string' || !ATTEMPT_ID_RE.test(record.attemptId)
    || typeof record.phase !== 'string' || !PHASES.has(record.phase)
    || typeof record.recordedAt !== 'number' || !Number.isSafeInteger(record.recordedAt)
    || record.recordedAt < 0) return { ok: false };
  const optionalStrings: Array<[string, RegExp]> = [
    ['installedVersion', VERSION_RE],
    ['targetVersion', VERSION_RE],
    ['artifactSha256', SHA256_RE],
  ];
  for (const [key, pattern] of optionalStrings) {
    if (record[key] !== undefined && (typeof record[key] !== 'string' || !pattern.test(record[key]))) return { ok: false };
  }
  if (record.reason !== undefined && (typeof record.reason !== 'string' || record.reason.length < 1 || record.reason.length > 256)) return { ok: false };
  const allowed = new Set(['type', 'attemptId', 'phase', 'installedVersion', 'targetVersion', 'artifactSha256', 'reason', 'recordedAt']);
  if (Object.keys(record).some((key) => !allowed.has(key))) return { ok: false };
  return { ok: true, value: {
    type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
    attemptId: record.attemptId,
    phase: record.phase as ControlledNodeWorkerRefreshPhase,
    ...(typeof record.installedVersion === 'string' ? { installedVersion: record.installedVersion } : {}),
    ...(typeof record.targetVersion === 'string' ? { targetVersion: record.targetVersion } : {}),
    ...(typeof record.artifactSha256 === 'string' ? { artifactSha256: record.artifactSha256 } : {}),
    ...(typeof record.reason === 'string' ? { reason: record.reason.slice(0, 256) } : {}),
    recordedAt: record.recordedAt,
  } };
}
