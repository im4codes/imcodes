export const SUPERVISION_AUDIT_ACTIONS = {
  DEFAULTS_UPDATE: 'supervision.defaults_update',
  DEFAULTS_DELETE: 'supervision.defaults_delete',
  DEFAULTS_AUTO_RESOLVE: 'supervision.defaults_auto_resolve',
} as const;
export type SupervisionAuditAction = typeof SUPERVISION_AUDIT_ACTIONS[keyof typeof SUPERVISION_AUDIT_ACTIONS];

export const SUPERVISION_AUDIT_ACTOR_KINDS = {
  OWNER: 'owner',
  SHARE_PARTICIPANT: 'share_participant',
  DAEMON: 'daemon',
  MCP: 'mcp',
  AUTO_RESOLVE: 'auto_resolve',
} as const;
export type SupervisionAuditActorKind = typeof SUPERVISION_AUDIT_ACTOR_KINDS[keyof typeof SUPERVISION_AUDIT_ACTOR_KINDS];

export const SUPERVISION_AUDIT_SOURCE_TOOL_NAMES = {
  EXECUTION_POOL_SET: 'execution_pool_set',
  EXECUTION_POOL_SWITCH_MODELS: 'execution_pool_switch_models',
} as const;

export interface SupervisionDefaultsAuditSource {
  toolName?: string;
  sourceSessionName?: string;
  sourceProjectName?: string;
}

const MAX_TOOL_NAME_LEN = 80;
const MAX_SOURCE_NAME_LEN = 128;

function sanitizeAuditSourceString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

/**
 * Sanitize untrusted/optional daemon-provided auditSource metadata.
 * Ignores non-objects, unknown fields, control characters, and oversized strings
 * for strict backwards compatibility across older/newer daemons and servers.
 */
export function sanitizeSupervisionDefaultsAuditSource(raw: unknown): SupervisionDefaultsAuditSource | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const toolName = sanitizeAuditSourceString(rec.toolName, MAX_TOOL_NAME_LEN);
  const sourceSessionName = sanitizeAuditSourceString(rec.sourceSessionName, MAX_SOURCE_NAME_LEN);
  const sourceProjectName = sanitizeAuditSourceString(rec.sourceProjectName, MAX_SOURCE_NAME_LEN);
  if (!toolName && !sourceSessionName && !sourceProjectName) return undefined;
  return {
    ...(toolName !== undefined ? { toolName } : {}),
    ...(sourceSessionName !== undefined ? { sourceSessionName } : {}),
    ...(sourceProjectName !== undefined ? { sourceProjectName } : {}),
  };
}
