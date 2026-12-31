import { isSessionAgentType, type SessionAgentType } from './agent-types.js';
import {
  AGENT_INSTALL_STATUS,
  AGENT_INSTALL_STAGE,
  type AgentInstallStatus,
  type AgentInstallStage,
} from './agent-install-progress.js';

export {
  AGENT_INSTALL_STATUS,
  AGENT_INSTALL_STAGE,
  type AgentInstallStatus,
  type AgentInstallStage,
};

export const AGENT_AVAILABILITY_MSG = {
  DETECT: 'session.detect_agents',
  RESULT: 'session.agents_availability',
  INSTALL: 'session.install_agent',
  INSTALL_PROGRESS: 'session.install_agent_progress',
} as const;

export interface AgentAvailabilityEntry {
  installed: boolean;
  /** Daemon-verified authentication readiness from local/live SDK probe (never exposes credentials). */
  loggedIn?: boolean;
  reason?: string;
  installable?: boolean;
}

export type AgentAvailabilityMap = Partial<Record<SessionAgentType, AgentAvailabilityEntry>> &
  Record<string, AgentAvailabilityEntry | undefined>;

export interface SessionAgentsAvailabilityMessage {
  type: typeof AGENT_AVAILABILITY_MSG.RESULT;
  agents: AgentAvailabilityMap;
  checkedAt: number;
}

export interface SessionInstallAgentMessage {
  type: typeof AGENT_AVAILABILITY_MSG.INSTALL;
  agentId: SessionAgentType;
}

export interface SessionInstallAgentProgressMessage {
  type: typeof AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS;
  agentId: SessionAgentType;
  status: AgentInstallStatus;
  stage: AgentInstallStage;
  percent?: number;
  detail?: string;
  error?: string;
  updatedAt: number;
}

const VALID_INSTALL_STATUSES: ReadonlySet<string> = new Set(Object.values(AGENT_INSTALL_STATUS));
const VALID_INSTALL_STAGES: ReadonlySet<string> = new Set(Object.values(AGENT_INSTALL_STAGE));

export function validateSessionInstallAgentMessage(value: unknown): SessionInstallAgentMessage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.type !== AGENT_AVAILABILITY_MSG.INSTALL) return null;
  if (typeof record.agentId !== 'string' || !isSessionAgentType(record.agentId)) return null;
  return {
    type: AGENT_AVAILABILITY_MSG.INSTALL,
    agentId: record.agentId,
  };
}

export function validateSessionInstallAgentProgressMessage(value: unknown): SessionInstallAgentProgressMessage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.type !== AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS) return null;
  if (typeof record.agentId !== 'string' || !isSessionAgentType(record.agentId)) return null;
  if (typeof record.status !== 'string' || !VALID_INSTALL_STATUSES.has(record.status)) return null;
  if (typeof record.stage !== 'string' || !VALID_INSTALL_STAGES.has(record.stage)) return null;
  if (typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt)) return null;
  const percent = typeof record.percent === 'number' && Number.isFinite(record.percent)
    ? Math.max(0, Math.min(100, Math.round(record.percent)))
    : undefined;
  const detail = typeof record.detail === 'string' && record.detail.length > 0
    ? record.detail.slice(0, 240)
    : undefined;
  const error = typeof record.error === 'string' && record.error.length > 0
    ? record.error.slice(0, 240)
    : undefined;
  return {
    type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
    agentId: record.agentId,
    status: record.status as AgentInstallStatus,
    stage: record.stage as AgentInstallStage,
    ...(percent !== undefined ? { percent } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt: record.updatedAt,
  };
}
