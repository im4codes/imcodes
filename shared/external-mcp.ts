import { DAEMON_COMMAND_TYPES } from './daemon-command-types.js';
import { DAEMON_MSG } from './daemon-events.js';
import {
  normalizeRemoteMcpExtensionInvokeResponse,
  type RemoteMcpExtensionInvokeResponse,
  type RemoteMcpToolTargetMachine,
} from './mcp-extensions.js';

export const EXTERNAL_MCP_PROTOCOL_VERSION = 1;
export const EXTERNAL_MCP_MAX_SOURCES_PER_NODE = 4;
export const EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE = 64;
export const EXTERNAL_MCP_MAX_TOOLS_PER_NODE = 128;
export const EXTERNAL_MCP_MAX_ALIASES_PER_GROUP = 12;
export const EXTERNAL_MCP_MAX_ALIAS_LENGTH = 64;
export const EXTERNAL_MCP_MAX_SUMMARY_LENGTH = 240;
export const EXTERNAL_MCP_MAX_DESCRIPTION_LENGTH = 1024;
export const EXTERNAL_MCP_MAX_ERROR_LENGTH = 512;

export const EXTERNAL_MCP_SOURCE_ID_PATTERN = /^[a-z0-9_-]{1,48}$/;
export const EXTERNAL_MCP_GROUP_ID_PATTERN = /^[a-z0-9_-]{1,48}$/;
export const EXTERNAL_MCP_TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
export const EXTERNAL_MCP_CORRELATION_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;

export const EXTERNAL_MCP_DEFAULT_TIMEOUT_MS = 30_000;
export const EXTERNAL_MCP_MIN_TIMEOUT_MS = 1_000;
export const EXTERNAL_MCP_MAX_TIMEOUT_MS = 120_000;

export const EXTERNAL_MCP_MAX_CATALOG_BYTES = 256 * 1024;
export const EXTERNAL_MCP_MAX_ARGUMENT_BYTES = 256 * 1024;
export const EXTERNAL_MCP_MAX_RESULT_BYTES = 4 * 1024 * 1024;

export const EXTERNAL_MCP_ACCESS_CLASS = {
  VIEW: 'view',
  EXECUTE: 'execute',
} as const;
export type ExternalMcpAccessClass =
  typeof EXTERNAL_MCP_ACCESS_CLASS[keyof typeof EXTERNAL_MCP_ACCESS_CLASS];

export const EXTERNAL_MCP_TARGET_MACHINE_ARG = 'machine';

export interface ExternalMcpGroupMeta {
  id: string;
  summary: string;
  aliases?: string[];
}

export interface ExternalMcpToolEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  accessClass?: ExternalMcpAccessClass;
}

export interface ExternalMcpSourceCatalog {
  sourceId: string;
  group: ExternalMcpGroupMeta;
  tools: ExternalMcpToolEntry[];
}

export interface ExternalMcpCatalogFrame {
  type: typeof DAEMON_MSG.EXTERNAL_MCP_CATALOG;
  version: typeof EXTERNAL_MCP_PROTOCOL_VERSION;
  sources: ExternalMcpSourceCatalog[];
}

export interface ExternalMcpInvokeFrame {
  type: typeof DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE;
  version: typeof EXTERNAL_MCP_PROTOCOL_VERSION;
  correlationId: string;
  sourceId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  timeoutMs: number;
}

export type ExternalMcpResultPayload =
  | {
      correlationId: string;
      ok: true;
      result: RemoteMcpExtensionInvokeResponse;
      durationMs?: number;
    }
  | {
      correlationId: string;
      ok: false;
      error: string;
      durationMs?: number;
    };

export type ExternalMcpResultFrame = ExternalMcpResultPayload & {
  type: typeof DAEMON_MSG.EXTERNAL_MCP_RESULT;
};

export type ExternalMcpValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

const utf8Encoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function serializedUtf8ByteLength(value: unknown): number | null {
  try {
    const json = JSON.stringify(value);
    if (typeof json !== 'string') return null;
    return utf8Encoder.encode(json).byteLength;
  } catch {
    return null;
  }
}

/** Fail closed to EXECUTE whenever `accessClass` is omitted or anything other than `view`. */
export function resolveExternalMcpAccessClass(value: unknown): ExternalMcpAccessClass {
  return value === EXTERNAL_MCP_ACCESS_CLASS.VIEW
    ? EXTERNAL_MCP_ACCESS_CLASS.VIEW
    : EXTERNAL_MCP_ACCESS_CLASS.EXECUTE;
}

export function clampExternalMcpTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return EXTERNAL_MCP_DEFAULT_TIMEOUT_MS;
  const int = Math.trunc(raw);
  if (int < EXTERNAL_MCP_MIN_TIMEOUT_MS) return EXTERNAL_MCP_MIN_TIMEOUT_MS;
  if (int > EXTERNAL_MCP_MAX_TIMEOUT_MS) return EXTERNAL_MCP_MAX_TIMEOUT_MS;
  return int;
}

export function validateExternalMcpCatalogFrame(
  raw: unknown,
): ExternalMcpValidationResult<ExternalMcpCatalogFrame> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'invalid_external_mcp_catalog_frame' };
  }
  if (raw.type !== DAEMON_MSG.EXTERNAL_MCP_CATALOG) {
    return { ok: false, error: 'invalid_external_mcp_catalog_type' };
  }
  if (raw.version !== EXTERNAL_MCP_PROTOCOL_VERSION) {
    return { ok: false, error: 'unsupported_external_mcp_version' };
  }
  const byteLength = serializedUtf8ByteLength(raw);
  if (byteLength === null) {
    return { ok: false, error: 'unserializable_external_mcp_catalog' };
  }
  if (byteLength > EXTERNAL_MCP_MAX_CATALOG_BYTES) {
    return { ok: false, error: 'external_mcp_catalog_too_large' };
  }
  if (!Array.isArray(raw.sources)) {
    return { ok: false, error: 'invalid_external_mcp_sources' };
  }
  if (raw.sources.length > EXTERNAL_MCP_MAX_SOURCES_PER_NODE) {
    return { ok: false, error: 'too_many_external_mcp_sources' };
  }

  const seenSourceIds = new Set<string>();
  const seenToolNames = new Set<string>();
  const sources: ExternalMcpSourceCatalog[] = [];
  let totalTools = 0;

  for (const rawSource of raw.sources) {
    if (!isPlainObject(rawSource)) {
      return { ok: false, error: 'invalid_external_mcp_source' };
    }
    const sourceId = typeof rawSource.sourceId === 'string' ? rawSource.sourceId : '';
    if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(sourceId)) {
      return { ok: false, error: 'invalid_external_mcp_source_id' };
    }
    if (seenSourceIds.has(sourceId)) {
      return { ok: false, error: 'duplicate_external_mcp_source_id' };
    }
    seenSourceIds.add(sourceId);

    if (!isPlainObject(rawSource.group)) {
      return { ok: false, error: 'invalid_external_mcp_group' };
    }
    const groupId = typeof rawSource.group.id === 'string' ? rawSource.group.id : '';
    if (!EXTERNAL_MCP_GROUP_ID_PATTERN.test(groupId)) {
      return { ok: false, error: 'invalid_external_mcp_group_id' };
    }
    const summary = typeof rawSource.group.summary === 'string' ? rawSource.group.summary.trim() : '';
    if (!summary || summary.length > EXTERNAL_MCP_MAX_SUMMARY_LENGTH) {
      return { ok: false, error: 'invalid_external_mcp_group_summary' };
    }
    let aliases: string[] | undefined;
    if (rawSource.group.aliases !== undefined) {
      if (
        !Array.isArray(rawSource.group.aliases)
        || rawSource.group.aliases.length > EXTERNAL_MCP_MAX_ALIASES_PER_GROUP
      ) {
        return { ok: false, error: 'invalid_external_mcp_group_aliases' };
      }
      aliases = [];
      const seenAliases = new Set<string>();
      for (const rawAlias of rawSource.group.aliases) {
        if (typeof rawAlias !== 'string') {
          return { ok: false, error: 'invalid_external_mcp_group_alias' };
        }
        const alias = rawAlias.trim();
        if (!alias || alias.length > EXTERNAL_MCP_MAX_ALIAS_LENGTH) {
          return { ok: false, error: 'invalid_external_mcp_group_alias' };
        }
        const lower = alias.toLowerCase();
        if (!seenAliases.has(lower)) {
          seenAliases.add(lower);
          aliases.push(alias);
        }
      }
    }

    if (!Array.isArray(rawSource.tools)) {
      return { ok: false, error: 'invalid_external_mcp_tools' };
    }
    if (rawSource.tools.length > EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE) {
      return { ok: false, error: 'too_many_external_mcp_tools_in_source' };
    }
    totalTools += rawSource.tools.length;
    if (totalTools > EXTERNAL_MCP_MAX_TOOLS_PER_NODE) {
      return { ok: false, error: 'too_many_external_mcp_tools_on_node' };
    }

    const tools: ExternalMcpToolEntry[] = [];
    for (const rawTool of rawSource.tools) {
      if (!isPlainObject(rawTool)) {
        return { ok: false, error: 'invalid_external_mcp_tool' };
      }
      const name = typeof rawTool.name === 'string' ? rawTool.name : '';
      if (!EXTERNAL_MCP_TOOL_NAME_PATTERN.test(name)) {
        return { ok: false, error: 'invalid_external_mcp_tool_name' };
      }
      if (seenToolNames.has(name)) {
        return { ok: false, error: 'duplicate_external_mcp_tool_name' };
      }
      seenToolNames.add(name);

      const description = typeof rawTool.description === 'string' ? rawTool.description.trim() : '';
      if (!description || description.length > EXTERNAL_MCP_MAX_DESCRIPTION_LENGTH) {
        return { ok: false, error: 'invalid_external_mcp_tool_description' };
      }
      if (!isPlainObject(rawTool.inputSchema)) {
        return { ok: false, error: 'invalid_external_mcp_tool_schema' };
      }
      if (rawTool.inputSchema.type !== undefined && rawTool.inputSchema.type !== 'object') {
        return { ok: false, error: 'invalid_external_mcp_tool_schema_type' };
      }
      if (rawTool.inputSchema.properties !== undefined && !isPlainObject(rawTool.inputSchema.properties)) {
        return { ok: false, error: 'invalid_external_mcp_tool_schema_properties' };
      }

      let accessClass: ExternalMcpAccessClass | undefined;
      if (rawTool.accessClass !== undefined) {
        if (
          rawTool.accessClass !== EXTERNAL_MCP_ACCESS_CLASS.VIEW
          && rawTool.accessClass !== EXTERNAL_MCP_ACCESS_CLASS.EXECUTE
        ) {
          return { ok: false, error: 'invalid_external_mcp_access_class' };
        }
        accessClass = rawTool.accessClass;
      }

      tools.push({
        name,
        description,
        inputSchema: rawTool.inputSchema,
        ...(accessClass !== undefined ? { accessClass } : {}),
      });
    }

    sources.push({
      sourceId,
      group: {
        id: groupId,
        summary,
        ...(aliases && aliases.length > 0 ? { aliases } : {}),
      },
      tools,
    });
  }

  return {
    ok: true,
    value: {
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources,
    },
  };
}

export function validateExternalMcpInvokeFrame(
  raw: unknown,
): ExternalMcpValidationResult<ExternalMcpInvokeFrame> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'invalid_external_mcp_invoke_frame' };
  }
  if (raw.type !== DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE) {
    return { ok: false, error: 'invalid_external_mcp_invoke_type' };
  }
  if (raw.version !== EXTERNAL_MCP_PROTOCOL_VERSION) {
    return { ok: false, error: 'unsupported_external_mcp_version' };
  }
  const correlationId = typeof raw.correlationId === 'string' ? raw.correlationId : '';
  if (!EXTERNAL_MCP_CORRELATION_ID_PATTERN.test(correlationId)) {
    return { ok: false, error: 'invalid_external_mcp_correlation_id' };
  }
  const sourceId = typeof raw.sourceId === 'string' ? raw.sourceId : '';
  if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(sourceId)) {
    return { ok: false, error: 'invalid_external_mcp_source_id' };
  }
  const toolName = typeof raw.toolName === 'string' ? raw.toolName : '';
  if (!EXTERNAL_MCP_TOOL_NAME_PATTERN.test(toolName)) {
    return { ok: false, error: 'invalid_external_mcp_tool_name' };
  }
  if (!isPlainObject(raw.arguments)) {
    return { ok: false, error: 'invalid_external_mcp_arguments' };
  }
  const argBytes = serializedUtf8ByteLength(raw.arguments);
  if (argBytes === null) {
    return { ok: false, error: 'unserializable_external_mcp_arguments' };
  }
  if (argBytes > EXTERNAL_MCP_MAX_ARGUMENT_BYTES) {
    return { ok: false, error: 'external_mcp_arguments_too_large' };
  }

  let timeoutMs = EXTERNAL_MCP_DEFAULT_TIMEOUT_MS;
  if (raw.timeoutMs !== undefined) {
    if (
      typeof raw.timeoutMs !== 'number'
      || !Number.isInteger(raw.timeoutMs)
      || raw.timeoutMs < EXTERNAL_MCP_MIN_TIMEOUT_MS
      || raw.timeoutMs > EXTERNAL_MCP_MAX_TIMEOUT_MS
    ) {
      return { ok: false, error: 'invalid_external_mcp_timeout_ms' };
    }
    timeoutMs = raw.timeoutMs;
  }

  return {
    ok: true,
    value: {
      type: DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      correlationId,
      sourceId,
      toolName,
      arguments: raw.arguments,
      timeoutMs,
    },
  };
}

export function validateExternalMcpResultFrame(
  raw: unknown,
): ExternalMcpValidationResult<ExternalMcpResultFrame> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'invalid_external_mcp_result_frame' };
  }
  if (raw.type !== DAEMON_MSG.EXTERNAL_MCP_RESULT) {
    return { ok: false, error: 'invalid_external_mcp_result_type' };
  }
  const correlationId = typeof raw.correlationId === 'string' ? raw.correlationId : '';
  if (!EXTERNAL_MCP_CORRELATION_ID_PATTERN.test(correlationId)) {
    return { ok: false, error: 'invalid_external_mcp_correlation_id' };
  }
  if (typeof raw.ok !== 'boolean') {
    return { ok: false, error: 'invalid_external_mcp_result_ok' };
  }

  let durationMs: number | undefined;
  if (raw.durationMs !== undefined) {
    if (typeof raw.durationMs !== 'number' || !Number.isFinite(raw.durationMs) || raw.durationMs < 0) {
      return { ok: false, error: 'invalid_external_mcp_duration_ms' };
    }
    durationMs = raw.durationMs;
  }

  const totalBytes = serializedUtf8ByteLength(raw);
  if (totalBytes === null) {
    return { ok: false, error: 'unserializable_external_mcp_result' };
  }
  if (totalBytes > EXTERNAL_MCP_MAX_RESULT_BYTES) {
    return { ok: false, error: 'external_mcp_result_too_large' };
  }

  if (raw.ok) {
    const normalized = normalizeRemoteMcpExtensionInvokeResponse(raw.result);
    if (!normalized.ok) {
      return { ok: false, error: normalized.error };
    }
    return {
      ok: true,
      value: {
        type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
        correlationId,
        ok: true,
        result: normalized.value,
        ...(durationMs !== undefined ? { durationMs } : {}),
      },
    };
  }

  const error = typeof raw.error === 'string' ? raw.error.trim() : '';
  if (!error || error.length > EXTERNAL_MCP_MAX_ERROR_LENGTH) {
    return { ok: false, error: 'invalid_external_mcp_result_error' };
  }
  return {
    ok: true,
    value: {
      type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
      correlationId,
      ok: false,
      error,
      ...(durationMs !== undefined ? { durationMs } : {}),
    },
  };
}

export function sortTargetMachines(
  targets: readonly RemoteMcpToolTargetMachine[],
): RemoteMcpToolTargetMachine[] {
  return [...targets].sort((left, right) => {
    const leftKey = left.nodeId ?? left.serverId;
    const rightKey = right.nodeId ?? right.serverId;
    return leftKey.localeCompare(rightKey)
      || left.serverId.localeCompare(right.serverId)
      || left.sourceId.localeCompare(right.sourceId);
  });
}

export function mergeTargetMachineIntoInputSchema(
  inputSchema: Record<string, unknown>,
  targetMachines: readonly RemoteMcpToolTargetMachine[],
): Record<string, unknown> {
  const existingProperties = isPlainObject(inputSchema.properties) ? inputSchema.properties : {};
  if (Object.prototype.hasOwnProperty.call(existingProperties, EXTERNAL_MCP_TARGET_MACHINE_ARG)) {
    return inputSchema;
  }
  const available = targetMachines
    .map((target) => target.nodeId ?? target.serverId)
    .join(', ');
  const description = available
    ? `Target controlled node ID or server ID (available: ${available}).`
    : 'Target controlled node ID or server ID.';
  return {
    ...inputSchema,
    ...(inputSchema.type === undefined ? { type: 'object' } : {}),
    properties: {
      ...existingProperties,
      [EXTERNAL_MCP_TARGET_MACHINE_ARG]: {
        type: 'string',
        description,
      },
    },
  };
}

export function providerSchemaDeclaresTargetMachineArg(inputSchema: Record<string, unknown>): boolean {
  return isPlainObject(inputSchema.properties)
    && Object.prototype.hasOwnProperty.call(inputSchema.properties, EXTERNAL_MCP_TARGET_MACHINE_ARG);
}
