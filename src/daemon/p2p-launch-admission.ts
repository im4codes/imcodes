import { P2P_TERMINAL_RUN_STATUSES, type P2pRunStatus } from '../../shared/p2p-status.js';

export type P2pLaunchOriginKind = 'manual' | 'cron' | 'supervision';

export interface P2pLaunchOrigin {
  kind: P2pLaunchOriginKind;
  commandId?: string;
  cronJobId?: string;
  cronExecutionId?: string;
  supervisionRunId?: string;
}

export interface P2pAdmissionRunSnapshot {
  id: string;
  mainSession: string;
  initiatorSession: string;
  status: P2pRunStatus;
  launchOrigin?: P2pLaunchOrigin;
}

export interface P2pLaunchAdmissionInput {
  mainSession: string;
  origin?: P2pLaunchOrigin;
  activeRuns: readonly P2pAdmissionRunSnapshot[];
}

export type P2pLaunchAdmissionResult = { ok: true };

export function evaluateP2pLaunchAdmission(_input: P2pLaunchAdmissionInput): P2pLaunchAdmissionResult {
  return { ok: true };
}

export function sanitizeP2pLaunchOriginForProjection(origin: P2pLaunchOrigin | undefined): Record<string, unknown> | undefined {
  if (!origin) return undefined;
  const base: Record<string, unknown> = { kind: origin.kind };
  if (origin.commandId) base.commandId = origin.commandId;
  if (origin.cronJobId) base.cronJobId = origin.cronJobId;
  if (origin.cronExecutionId) base.cronExecutionId = origin.cronExecutionId;
  if (origin.supervisionRunId) base.supervisionRunId = origin.supervisionRunId;
  return base;
}

export function hasActiveP2pRunForMainSession(
  activeRuns: readonly P2pAdmissionRunSnapshot[],
  mainSession: string,
): boolean {
  return activeRuns.some((run) => run.mainSession === mainSession && !P2P_TERMINAL_RUN_STATUSES.has(run.status));
}
