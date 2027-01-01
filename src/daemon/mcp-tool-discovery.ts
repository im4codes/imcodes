import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeObjectSchema, safeParseAsync } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  MCP_TOOL_DISCOVERY_LIMITS,
  MCP_TOOL_DISCOVERY_DESCRIPTION,
  MCP_TOOL_GROUP_QUERY_PREFIX,
  MCP_TOOL_GROUPS,
  MCP_TOOL_DISCOVERY_NAME,
  MCP_TOOL_DISCOVERY_REASON,
  MCP_TOOL_DISCOVERY_STATUS,
  MCP_TOOL_CATALOG_MODES,
  type McpToolCatalogMode,
  type McpToolGroupDefinition,
  isDefaultActiveMcpTool,
} from '../../shared/mcp-tool-discovery.js';
import {
  RETIRED_SUPERVISION_MCP_MESSAGE,
  RETIRED_SUPERVISION_MCP_TOOL_SET,
} from '../../shared/memory-mcp-contracts.js';
import {
  SESSION_IDENTITY_MCP_TOOLS,
  SESSION_IDENTITY_SET_APPEND_DISABLED_MESSAGE,
} from '../../shared/session-identity.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import { WORK_REPORT_MCP_TOOL_NAME_LIST } from '../../shared/work-reports.js';
import { WORK_PLAN_MCP_TOOL_NAME_LIST } from '../../shared/work-plans.js';
import {
  REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS,
  type RemoteMcpExtensionCatalogResponse,
  type RemoteMcpExtensionContentBlock,
  type RemoteMcpToolDescriptor,
  type RemoteMcpToolTargetMachine,
} from '../../shared/mcp-extensions.js';
import {
  EXTERNAL_MCP_TARGET_MACHINE_ARG,
  canonicalJsonStringify,
  sortTargetMachines,
} from '../../shared/external-mcp.js';
import {
  EXTERNAL_MCP_HINT_MAX_GROUPS,
  EXTERNAL_MCP_HINT_MAX_SUMMARY_CHARS,
  EXTERNAL_MCP_PREVIEW_MAX_TOOLS_PER_GROUP,
  normalizeExternalMcpGroupId,
  sanitizeExternalMcpHintText,
} from '../../shared/external-mcp-hint.js';
import {
  createCrossProcessAclTracker,
  type RemoteMcpExtensionInvokeBinding,
  type RemoteMcpExtensionListOutcome,
  type RemoteMcpExtensionsClient,
} from './mcp-extensions-client.js';
import logger from '../util/logger.js';
import { IMCODES_MEMORY_MCP_BACKEND_ENV } from './mcp-stdio-lifecycle.js';

const WORK_REPORT_TOOL_NAME_SET: ReadonlySet<string> = new Set([
  ...WORK_REPORT_MCP_TOOL_NAME_LIST,
  ...WORK_PLAN_MCP_TOOL_NAME_LIST,
]);

const REMOTE_INVOCATION_LOCK_SYMBOL = Symbol('imcodesRemoteInvocationLock');
const REMOTE_INVOCATION_LOCK_SKIP_SYMBOLS: ReadonlySet<symbol> = new Set([REMOTE_INVOCATION_LOCK_SYMBOL]);

/**
 * Safely read an `AbortSignal` from an MCP handler `extra` object at most once.
 * Throwing getters are treated as no usable parent signal so the guard's own
 * timeout and concurrency controls remain active.
 */
export function readAbortSignalSafely(rawExtra: unknown): AbortSignal | undefined {
  if (!rawExtra || typeof rawExtra !== 'object' || Array.isArray(rawExtra)) {
    return undefined;
  }
  try {
    const candidate = (rawExtra as { signal?: unknown }).signal;
    return candidate instanceof AbortSignal ? candidate : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Clone an MCP handler `extra` object while preserving every own symbol property
 * descriptor (including non-enumerable symbols such as invocation locks) without
 * triggering getters on symbols or repeatedly evaluating a `signal` getter.
 * When `options.signal` is omitted, any usable `AbortSignal` (including from a
 * non-enumerable property/getter) is read once and materialized as a plain data
 * property so downstream guards never lose or re-evaluate it.
 */
export function cloneExtraPreservingSymbols(
  rawExtra: unknown,
  options: {
    signal?: AbortSignal;
    skipSymbols?: ReadonlySet<symbol>;
  } = {},
): Record<string, unknown> {
  const nextExtra: Record<string, unknown> = {};
  if (rawExtra && typeof rawExtra === 'object' && !Array.isArray(rawExtra)) {
    const source = rawExtra as Record<PropertyKey, unknown>;
    for (const key of Object.keys(source)) {
      if (key === 'signal') continue;
      nextExtra[key] = source[key];
    }
    if (options.signal === undefined) {
      const parentSignal = readAbortSignalSafely(source);
      if (parentSignal) {
        Object.defineProperty(nextExtra, 'signal', {
          value: parentSignal,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    for (const sym of Object.getOwnPropertySymbols(source)) {
      if (options.skipSymbols?.has(sym)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(source, sym);
      if (descriptor) {
        Object.defineProperty(nextExtra, sym, descriptor);
      }
    }
  }
  if (options.signal !== undefined) {
    Object.defineProperty(nextExtra, 'signal', {
      value: options.signal,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return nextExtra;
}

/**
 * Iteratively compare two parsed JSON values with exact JSON semantics (`-0 === 0`,
 * own enumerable keys including `"__proto__"`, ordered arrays) without recursion so
 * deeply nested valid JSON candidates never trigger `RangeError`.
 */
function areJsonValuesEqual(leftRoot: unknown, rightRoot: unknown): boolean {
  const stack: Array<[unknown, unknown]> = [[leftRoot, rightRoot]];
  while (stack.length > 0) {
    const [left, right] = stack.pop()!;
    if (left === right) continue;
    if (
      left === null
      || right === null
      || typeof left !== 'object'
      || typeof right !== 'object'
    ) {
      return false;
    }
    const leftIsArray = Array.isArray(left);
    if (leftIsArray !== Array.isArray(right)) {
      return false;
    }
    if (leftIsArray) {
      const rightArr = right as unknown[];
      if (left.length !== rightArr.length) {
        return false;
      }
      for (let i = 0; i < left.length; i += 1) {
        stack.push([left[i], rightArr[i]]);
      }
      continue;
    }
    const leftObj = left as Record<string, unknown>;
    const rightObj = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftObj);
    if (leftKeys.length !== Object.keys(rightObj).length) {
      return false;
    }
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(rightObj, key)) {
        return false;
      }
      stack.push([leftObj[key], rightObj[key]]);
    }
  }
  return true;
}

/**
 * Append a serialized JSON text block for `structuredContent` on remote MCP extension
 * results when no existing text block already carries semantically equivalent JSON.
 * Preserves existing block order and immutability, skips oversized payloads exceeding
 * `REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS`, isolates candidate comparison errors (including
 * deeply nested JSON stack overflows), and verifies equality iteratively with JSON
 * semantics (`-0 === 0` and own `"__proto__"` keys preserved).
 */
export function appendStructuredContentTextBlock(
  content: RemoteMcpExtensionContentBlock[],
  structuredContent: unknown,
): RemoteMcpExtensionContentBlock[] {
  if (structuredContent === undefined) {
    return content;
  }
  let serialized: string;
  try {
    const raw = JSON.stringify(structuredContent);
    if (typeof raw !== 'string' || raw.length === 0) {
      return content;
    }
    serialized = raw;
  } catch {
    return content;
  }
  if (serialized.length > REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS) {
    return content;
  }
  let parsedTargetLoaded = false;
  let targetParsedOk = false;
  let parsedTarget: unknown;
  let canonicalTarget: string | undefined;
  const ensureTargetComparison = (): boolean => {
    if (parsedTargetLoaded) {
      return targetParsedOk;
    }
    parsedTargetLoaded = true;
    try {
      parsedTarget = JSON.parse(serialized);
      targetParsedOk = true;
    } catch {
      return false;
    }
    try {
      canonicalTarget = canonicalJsonStringify(parsedTarget);
    } catch {
      canonicalTarget = undefined;
    }
    return true;
  };
  for (const block of content) {
    if (block.type !== 'text') continue;
    if (block.text === serialized) {
      return content;
    }
    const trimmed = block.text.trim();
    if (trimmed === serialized) {
      return content;
    }
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      continue;
    }
    let parsedBlock: unknown;
    try {
      parsedBlock = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!ensureTargetComparison()) {
      continue;
    }
    let blockCanonical: string | undefined;
    try {
      blockCanonical = canonicalJsonStringify(parsedBlock);
    } catch {
      blockCanonical = undefined;
    }
    if (blockCanonical !== undefined && canonicalTarget !== undefined && blockCanonical !== canonicalTarget) {
      continue;
    }
    if (areJsonValuesEqual(parsedBlock, parsedTarget)) {
      return content;
    }
  }
  return [...content, { type: 'text', text: serialized }];
}

interface RegisteredRemoteEntry {
  readonly tool: RegisteredTool;
  readonly name: string;
  readonly fingerprint: string;
  readonly binding?: RemoteMcpExtensionInvokeBinding;
  readonly targetMachines?: readonly RemoteMcpToolTargetMachine[];
  readonly targetValidators?: ReadonlyMap<string, ReturnType<AjvJsonSchemaValidator['getValidator']>>;
  readonly actorKey: string;
}

function normalizeRemoteSchema(desc: RemoteMcpToolDescriptor): Record<string, unknown> {
  return desc.inputSchema && typeof desc.inputSchema === 'object' && !Array.isArray(desc.inputSchema)
    ? desc.inputSchema
    : { type: 'object', properties: {} };
}

function normalizeTargetMachinesForBinding(
  targets?: readonly RemoteMcpToolTargetMachine[],
): readonly RemoteMcpToolTargetMachine[] | undefined {
  if (!Array.isArray(targets) || targets.length === 0) return undefined;
  return Object.freeze(
    sortTargetMachines(targets).map((target) => Object.freeze({
      serverId: target.serverId,
      ...(target.nodeId ? { nodeId: target.nodeId } : {}),
      ...(target.name ? { name: target.name } : {}),
      sourceId: target.sourceId,
      ...(target.inputSchema && typeof target.inputSchema === 'object' && !Array.isArray(target.inputSchema)
        ? { inputSchema: target.inputSchema }
        : {}),
    })),
  );
}

function computeRemoteToolFingerprint(desc: RemoteMcpToolDescriptor): string {
  const targets = normalizeTargetMachinesForBinding(desc.targetMachines);
  return canonicalJsonStringify({
    d: desc.description,
    s: normalizeRemoteSchema(desc),
    ...(targets ? { t: targets } : {}),
  });
}

function tryCompileRemoteValidator(
  schema: Record<string, unknown>,
  toolName: string,
): ReturnType<AjvJsonSchemaValidator['getValidator']> | null {
  try {
    return new AjvJsonSchemaValidator().getValidator(schema);
  } catch (err) {
    logger.warn(
      { toolName, error: err instanceof Error ? err.message : String(err) },
      'Rejected remote MCP extension tool with uncompilable JSON Schema',
    );
    return null;
  }
}

function resolveRemoteTargetServerId(
  toolName: string,
  targetMachines: readonly RemoteMcpToolTargetMachine[] | undefined,
  args: Record<string, unknown>,
): { ok: true; targetServerId?: string } | { ok: false; error: string } {
  if (!targetMachines || targetMachines.length === 0) {
    return { ok: true };
  }
  const availableIds = targetMachines.map((target) => target.nodeId ?? target.serverId);
  const availableLabel = availableIds.join(', ');
  const hasMachineArg = Object.prototype.hasOwnProperty.call(args, EXTERNAL_MCP_TARGET_MACHINE_ARG)
    && args[EXTERNAL_MCP_TARGET_MACHINE_ARG] !== undefined;
  if (hasMachineArg) {
    const rawMachine = args[EXTERNAL_MCP_TARGET_MACHINE_ARG];
    if (typeof rawMachine !== 'string' || !rawMachine.trim()) {
      return {
        ok: false,
        error: `invalid ${EXTERNAL_MCP_TARGET_MACHINE_ARG} argument for ${toolName}; available nodes: ${availableLabel}`,
      };
    }
    const requested = rawMachine.trim();
    const matched = targetMachines.filter(
      (target) => target.nodeId === requested || target.serverId === requested,
    );
    if (matched.length === 1) {
      return { ok: true, targetServerId: matched[0]!.serverId };
    }
    if (matched.length > 1) {
      return {
        ok: false,
        error: `ambiguous ${EXTERNAL_MCP_TARGET_MACHINE_ARG} "${requested}" for ${toolName}; available nodes: ${availableLabel}`,
      };
    }
    return {
      ok: false,
      error: `unknown ${EXTERNAL_MCP_TARGET_MACHINE_ARG} "${requested}" for ${toolName}; available nodes: ${availableLabel}`,
    };
  }
  if (targetMachines.length === 1) {
    return { ok: true, targetServerId: targetMachines[0]!.serverId };
  }
  return {
    ok: false,
    error: `${toolName} is available on multiple controlled nodes; pass "${EXTERNAL_MCP_TARGET_MACHINE_ARG}" with one of: ${availableLabel}`,
  };
}

interface LockedRemoteInvocation {
  readonly tool: RegisteredTool;
  readonly entry: RegisteredRemoteEntry;
  readonly selectionGeneration: number;
  readonly selectionSeq: number;
  readonly actorKey: string;
}

export type RegisteredMcpToolCatalog = Map<string, RegisteredTool>;

const EMPTY_OBJECT_JSON_SCHEMA = { type: 'object', properties: {} } as const;

const searchInput = z.strictObject({
  query: z.string().trim().min(1).max(MCP_TOOL_DISCOVERY_LIMITS.QUERY_CHARS)
    .describe('Tool name, phrase, or group:<id>.'),
  activate: z.boolean().optional()
    .describe('Publish schema view (default true).'),
  // Kept as one compact map so the always-visible bootstrap schema remains
  // inside its hard byte budget. Runtime validation below still requires the
  // exact { name, arguments } shape before invoking an authoritative handler.
  fallbackCall: z.record(z.string(), z.unknown()).optional(),
});

type CallableRegisteredTool = (
  args: unknown,
  extra: unknown,
) => CallToolResult | Promise<CallToolResult>;

type ZeroArgumentRegisteredTool = (
  extra: unknown,
) => CallToolResult | Promise<CallToolResult>;

function discoveryError(error: string) {
  const result = {
    status: MCP_TOOL_DISCOVERY_STATUS.ERROR,
    reason: MCP_TOOL_DISCOVERY_REASON.VALIDATION_FAILED,
    error,
  };
  return { structuredContent: result, content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: true };
}

function normalizeRemoteListOutcome(
  raw: RemoteMcpExtensionListOutcome | RemoteMcpExtensionCatalogResponse | null,
): RemoteMcpExtensionCatalogResponse | null {
  if (!raw || typeof raw !== 'object') return null;
  if ('status' in raw) {
    if (raw.status !== 'ok' || !raw.catalog || !Array.isArray(raw.catalog.tools)) return null;
    return {
      groups: Array.isArray(raw.catalog.groups) ? raw.catalog.groups : [],
      tools: raw.catalog.tools,
    };
  }
  if (!Array.isArray(raw.tools)) return null;
  return {
    groups: Array.isArray(raw.groups) ? raw.groups : [],
    tools: raw.tools,
  };
}

function matchScore(query: string, name: string, description: string): number {
  const normalizedName = name.toLowerCase();
  const normalizedDescription = description.toLowerCase();
  if (normalizedName === query) return 100;
  if (normalizedName.startsWith(query)) return 80;
  if (normalizedName.includes(query)) return 60;
  const tokens = query.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (tokens.length === 0) return 0;
  const nameWords = normalizedName.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const descWords = normalizedDescription.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const matched = tokens.filter((token) => {
    if (/^[a-z0-9]+$/.test(token)) {
      return nameWords.some((word) => word.startsWith(token)) || descWords.some((word) => word.startsWith(token));
    }
    return normalizedName.includes(token) || normalizedDescription.includes(token);
  });
  return matched.length === tokens.length ? 20 + matched.length : 0;
}

function normalizeGroupAlias(value: string): string {
  return value.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
}

const EXTERNAL_MCP_LISTING_QUERIES: ReadonlySet<string> = new Set([
  'extensions',
  'external',
  'remote',
  'external mcp',
  'mcp extensions',
]);

function remoteTargetSearchText(targets: readonly RemoteMcpToolTargetMachine[] | undefined): string {
  if (!Array.isArray(targets) || targets.length === 0) return '';
  const parts: string[] = [];
  for (const target of targets) {
    if (target.nodeId) parts.push(target.nodeId);
    if (target.name) parts.push(target.name);
    if (target.sourceId) parts.push(target.sourceId);
    if (target.serverId) parts.push(target.serverId);
  }
  return parts.join(' ');
}

function compactDescription(value: string | undefined): string {
  if (!value) return '';
  const singleLine = value.replace(/\s+/g, ' ').trim();
  return singleLine.length <= 180 ? singleLine : `${singleLine.slice(0, 177)}...`;
}

function registeredInputSchema(
  tool: RegisteredTool,
  overrideJsonSchema?: Record<string, unknown>,
): Record<string, unknown> {
  if (overrideJsonSchema) {
    return overrideJsonSchema;
  }
  if (!tool.inputSchema) {
    return { type: 'object', properties: {}, additionalProperties: false };
  }
  const schema = normalizeObjectSchema(tool.inputSchema);
  return schema
    ? toJsonSchemaCompat(schema, { target: 'draft-2020-12', pipeStrategy: 'input' })
    : { type: 'object', properties: {}, additionalProperties: false };
}

/**
 * Keep one tiny bootstrap surface visible while every registered tool remains
 * service-active. RegisteredTool.enabled is used only as this connection's
 * bounded schema-publication switch; it is not capability activation,
 * installation, eligibility, or authority.
 */
export function registerMcpToolDiscovery(
  server: McpServer,
  tools: RegisteredMcpToolCatalog,
  options: {
    catalogMode?: McpToolCatalogMode;
    remoteExtensions?: RemoteMcpExtensionsClient;
    actorUserId?: string;
    resolveActorUserId?: () => string | undefined;
    hiddenCompatTools?: ReadonlyMap<string, RegisteredTool>;
  } = {},
): RegisteredTool {
  const staticFullCatalog = options.catalogMode === MCP_TOOL_CATALOG_MODES.STATIC_FULL;
  const builtinToolNames = new Set(tools.keys());
  const builtinGroupIds = new Set(MCP_TOOL_GROUPS.map((group) => group.id));
  const remoteTools = new Map<string, RegisteredTool>();
  const remoteToolFingerprints = new Map<string, string>();
  const remoteRawSchemas = new Map<string, Record<string, unknown>>();
  const remoteEntries = new Map<string, RegisteredRemoteEntry>();
  // Validator per (connection, descriptorFingerprint) using an isolated AJV instance
  // so identical `$id` values across callers or catalog revisions never shadow constraints.
  const remoteValidators = new Map<string, ReturnType<AjvJsonSchemaValidator['getValidator']>>();

  const resolveAclSelector = () => {
    const actor = options.remoteExtensions?.getEffectiveActorUserId?.()?.trim()
      || options.resolveActorUserId?.()?.trim()
      || options.actorUserId?.trim();
    return actor ? { actorUserId: actor } : undefined;
  };

  for (const [name, tool] of tools) tool.enabled = staticFullCatalog || isDefaultActiveMcpTool(name);

  let catalogGeneration = 1;
  let publicationSeq = 0;
  let remoteSelectionGeneration = 0;
  let latestSelectionSeq = 0;
  let latestCatalogSeq = 0;
  let aclGeneration = 0;
  let lastObservedActorKey = resolveAclSelector()?.actorUserId ?? '';
  const latestRemoteDescriptors = new Map<string, RemoteMcpToolDescriptor>();
  const latestRemoteGroupsById = new Map<string, { id: string; summary: string; aliases: string[]; tools: string[] }>();

  const registeredToolsRecord = (): Record<string, RegisteredTool> | undefined => (
    (server as unknown as { _registeredTools?: Record<string, RegisteredTool> })._registeredTools
  );

  const removeRemoteToolRegistration = (existingName: string, existingTool: RegisteredTool): boolean => {
    const wasEnabled = existingTool.enabled === true;
    existingTool.enabled = false;
    const registeredMap = registeredToolsRecord();
    if (registeredMap && typeof registeredMap === 'object') {
      delete registeredMap[existingName];
    } else {
      existingTool.remove();
    }
    tools.delete(existingName);
    remoteTools.delete(existingName);
    remoteToolFingerprints.delete(existingName);
    remoteRawSchemas.delete(existingName);
    remoteEntries.delete(existingName);
    remoteValidators.delete(existingName);
    return wasEnabled;
  };

  const revokeAllRemoteTools = (notifyHost = true): boolean => {
    remoteSelectionGeneration += 1;
    aclGeneration += 1;
    latestRemoteDescriptors.clear();
    latestRemoteGroupsById.clear();
    lastObservedActorKey = resolveAclSelector()?.actorUserId ?? '';
    let hadPublished = false;
    for (const [existingName, existingTool] of [...remoteTools.entries()]) {
      if (removeRemoteToolRegistration(existingName, existingTool)) {
        hadPublished = true;
      }
    }
    if (hadPublished) {
      catalogGeneration += 1;
      if (notifyHost) {
        server.sendToolListChanged();
      }
    }
    return hadPublished;
  };

  const aclTracker = createCrossProcessAclTracker(
    resolveAclSelector,
    () => {
      revokeAllRemoteTools(true);
    },
  );

  const syncRemoteStateBeforeRequest = (): boolean => {
    if (!options.remoteExtensions) return false;
    const aclSel = resolveAclSelector();
    const currentActorKey = aclSel?.actorUserId ?? '';
    if (currentActorKey !== lastObservedActorKey) {
      aclTracker.onActorSelected(aclSel);
      const revoked = revokeAllRemoteTools(false);
      options.remoteExtensions.invalidate?.('actor_changed');
      return revoked;
    }
    if (aclTracker.checkDiskChange()) {
      const revoked = revokeAllRemoteTools(false);
      options.remoteExtensions.invalidate?.('cross_process_acl_invalidated');
      return revoked;
    }
    return false;
  };

  const verifyPublishedRemoteActorAndAcl = async (): Promise<void> => {
    if (!options.remoteExtensions) return;
    if (remoteTools.size > 0 && options.remoteExtensions.refreshTurnActor) {
      const outcome = await options.remoteExtensions.refreshTurnActor().catch(() => 'denied' as const);
      if (outcome === false || outcome === 'denied') {
        revokeAllRemoteTools(false);
        return;
      }
      if (outcome === 'stale') {
        return;
      }
    }
    syncRemoteStateBeforeRequest();
  };

  const unsubscribeRemoteInvalidation = options.remoteExtensions?.onInvalidated?.(() => {
    revokeAllRemoteTools(true);
  });

  const lowLevelServer = (server as unknown as {
    server?: {
      onclose?: () => void;
      setRequestHandler?: typeof server.server.setRequestHandler;
    };
  }).server;
  if (lowLevelServer) {
    const prevOnClose = lowLevelServer.onclose;
    lowLevelServer.onclose = () => {
      unsubscribeRemoteInvalidation?.();
      aclTracker.dispose();
      options.remoteExtensions?.dispose?.();
      prevOnClose?.();
    };
  }

  const isLockedInvocationCurrent = (lock: LockedRemoteInvocation): boolean => {
    const currentEntry = remoteEntries.get(lock.entry.name);
    const currentActorKey = resolveAclSelector()?.actorUserId ?? '';
    return Boolean(
      currentEntry
      && currentEntry === lock.entry
      && currentEntry.tool === lock.tool
      && tools.get(lock.entry.name) === lock.tool
      && remoteTools.get(lock.entry.name) === lock.tool
      && lock.tool.enabled === true
      && lock.selectionGeneration === remoteSelectionGeneration
      && lock.selectionSeq === latestSelectionSeq
      && currentActorKey === lock.actorKey
    );
  };

  const attachLockedInvocationExtra = (extra: unknown, lock: LockedRemoteInvocation): unknown => {
    const base = cloneExtraPreservingSymbols(extra, {
      skipSymbols: REMOTE_INVOCATION_LOCK_SKIP_SYMBOLS,
    });
    Object.defineProperty(base, REMOTE_INVOCATION_LOCK_SYMBOL, {
      value: lock,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return base;
  };

  const invokeRegisteredToolUnified = async (
    name: string,
    tool: RegisteredTool,
    rawArgs: unknown,
    extra: unknown,
    mode: 'direct' | 'fallback',
  ): Promise<CallToolResult> => {
    if (!tool.enabled || typeof tool.handler !== 'function') {
      if (mode === 'direct') {
        throw new McpError(ErrorCode.InvalidParams, `Tool ${name} disabled`);
      }
      return discoveryError('fallback tool is not callable');
    }

    const remoteEntry = remoteEntries.get(name);
    const remoteValidator = remoteValidators.get(name);
    if (remoteEntry || remoteValidator) {
      if (!remoteEntry || remoteEntry.tool !== tool || remoteTools.get(name) !== tool || !remoteValidator) {
        if (mode === 'direct') {
          throw new McpError(ErrorCode.InvalidParams, `Tool ${name} is no longer current`);
        }
        return discoveryError(`remote extension tool ${name} is no longer active`);
      }
      const candidateArgs = rawArgs === undefined ? {} : rawArgs;
      if (typeof candidateArgs !== 'object' || candidateArgs === null || Array.isArray(candidateArgs)) {
        const msg = `Input validation error: Invalid arguments for tool ${name}: expected object`;
        if (mode === 'direct') throw new McpError(ErrorCode.InvalidParams, msg);
        return discoveryError('fallback tool arguments failed validation: expected object');
      }
      let activeValidator = remoteValidator;
      if (remoteEntry.targetValidators && remoteEntry.targetValidators.size > 0) {
        const resolved = resolveRemoteTargetServerId(
          name,
          remoteEntry.targetMachines,
          candidateArgs as Record<string, unknown>,
        );
        if (!resolved.ok || !resolved.targetServerId) {
          const detail = resolved.ok ? 'target machine is required' : resolved.error;
          if (mode === 'direct') {
            throw new McpError(ErrorCode.InvalidParams, `Input validation error: Invalid arguments for tool ${name}: ${detail}`);
          }
          return discoveryError(detail);
        }
        const targetValidator = remoteEntry.targetValidators.get(resolved.targetServerId);
        if (!targetValidator) {
          const detail = `unknown target schema for ${resolved.targetServerId}`;
          if (mode === 'direct') throw new McpError(ErrorCode.InvalidParams, detail);
          return discoveryError(detail);
        }
        activeValidator = targetValidator;
      }
      const checked = activeValidator(candidateArgs);
      if (!checked.valid) {
        const detail = checked.errorMessage ?? 'schema validation failed';
        if (mode === 'direct') {
          throw new McpError(ErrorCode.InvalidParams, `Input validation error: Invalid arguments for tool ${name}: ${detail}`);
        }
        return discoveryError(`fallback tool arguments failed validation: ${detail}`);
      }
      const lockedContext: LockedRemoteInvocation = Object.freeze({
        tool,
        entry: remoteEntry,
        selectionGeneration: remoteSelectionGeneration,
        selectionSeq: latestSelectionSeq,
        actorKey: resolveAclSelector()?.actorUserId ?? '',
      });
      return (tool.handler as CallableRegisteredTool)(checked.data, attachLockedInvocationExtra(extra, lockedContext));
    }

    let result: CallToolResult;
    if (tool.inputSchema) {
      const schema = normalizeObjectSchema(tool.inputSchema) ?? tool.inputSchema;
      const parsed = await safeParseAsync(schema, rawArgs ?? {});
      if (!parsed.success) {
        const detail = 'error' in parsed && parsed.error
          ? (parsed.error instanceof z.ZodError && parsed.error.issues[0]
            ? `${parsed.error.issues[0].path.length > 0 ? `${parsed.error.issues[0].path.join('.')}: ` : ''}${parsed.error.issues[0].message}`
            : String(parsed.error))
          : 'Invalid arguments';
        if (
          name === SESSION_IDENTITY_MCP_TOOLS.SET
          && rawArgs
          && typeof rawArgs === 'object'
          && !Array.isArray(rawArgs)
          && Object.prototype.hasOwnProperty.call(rawArgs, 'append')
        ) {
          const appendErr = {
            status: MCP_TOOL_DISCOVERY_STATUS.ERROR,
            reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
            message: SESSION_IDENTITY_SET_APPEND_DISABLED_MESSAGE,
          };
          return {
            structuredContent: appendErr,
            content: [{ type: 'text' as const, text: JSON.stringify(appendErr) }],
            isError: true,
          };
        }
        if (WORK_REPORT_TOOL_NAME_SET.has(name)) {
          const result = {
            status: MCP_TOOL_DISCOVERY_STATUS.ERROR,
            reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
            message: sanitizeMcpErrorMessage(`Invalid arguments for tool ${name}: ${detail}`),
          };
          return {
            structuredContent: result,
            content: [{ type: 'text' as const, text: JSON.stringify(result) }],
            isError: true,
          };
        }
        if (mode === 'direct') {
          throw new McpError(ErrorCode.InvalidParams, `Input validation error: Invalid arguments for tool ${name}: ${detail}`);
        }
        return discoveryError('fallback tool arguments failed validation');
      }
      result = await (tool.handler as CallableRegisteredTool)(parsed.data, extra);
    } else {
      const argObj = rawArgs === undefined ? {} : rawArgs;
      if (typeof argObj !== 'object' || argObj === null || Array.isArray(argObj) || Object.keys(argObj).length > 0) {
        if (mode === 'direct') {
          throw new McpError(ErrorCode.InvalidParams, `Input validation error: Invalid arguments for tool ${name}: expected empty arguments`);
        }
        return discoveryError('fallback tool arguments failed validation');
      }
      result = await (tool.handler as ZeroArgumentRegisteredTool)(extra);
    }

    // Direct fallback must preserve the same output-schema boundary as the
    // SDK's ordinary tools/call route. Error results intentionally skip output
    // validation, exactly as the SDK does; successful typed tools must provide
    // schema-valid structuredContent before anything reaches the model.
    if (tool.outputSchema && !result.isError) {
      if (!result.structuredContent) {
        if (mode === 'direct') {
          throw new McpError(ErrorCode.InvalidParams, `Output validation error: Tool ${name} missing structuredContent`);
        }
        return discoveryError('fallback tool output failed validation');
      }
      const schema = normalizeObjectSchema(tool.outputSchema) ?? tool.outputSchema;
      const parsed = await safeParseAsync(schema, result.structuredContent);
      if (!parsed.success) {
        if (mode === 'direct') {
          throw new McpError(ErrorCode.InvalidParams, `Output validation error: Invalid output for tool ${name}`);
        }
        return discoveryError('fallback tool output failed validation');
      }
    }
    return result;
  };

  const discoveryTool = server.registerTool(MCP_TOOL_DISCOVERY_NAME, {
    // This is the sole model-visible copy of the lazy-routing hint. Publishing
    // it as server instructions makes some hosts repeat it on every tool.
    description: MCP_TOOL_DISCOVERY_DESCRIPTION,
    inputSchema: searchInput,
  }, async ({ query, activate, fallbackCall }, extra) => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) {
      const result = {
        status: MCP_TOOL_DISCOVERY_STATUS.ERROR,
        reason: MCP_TOOL_DISCOVERY_REASON.VALIDATION_FAILED,
        error: 'query is required',
      };
      return { structuredContent: result, content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: true };
    }

    if (normalizedQuery === '*') {
      return discoveryError('wildcard MCP tool discovery is not supported; query one exact tool or group');
    }
    if (RETIRED_SUPERVISION_MCP_TOOL_SET.has(normalizedQuery)) {
      return discoveryError(RETIRED_SUPERVISION_MCP_MESSAGE);
    }

    const explicitGroupId = normalizedQuery.startsWith(MCP_TOOL_GROUP_QUERY_PREFIX)
      ? normalizedQuery.slice(MCP_TOOL_GROUP_QUERY_PREFIX.length)
      : null;
    const normalizedGroupAlias = normalizeGroupAlias(normalizedQuery);
    const builtinAliasedGroup = explicitGroupId === null
      ? MCP_TOOL_GROUPS.find((group) => group.aliases?.some(
          (alias) => normalizeGroupAlias(alias) === normalizedGroupAlias,
        )) ?? null
      : null;

    // Exact built-in tools, built-in groups, and built-in aliases MUST remain
    // local-first and zero-dependency so offline/unavailable extension endpoints
    // never block or delay ordinary built-in discovery or fallbackCall.
    const isBuiltinExactTool = builtinToolNames.has(normalizedQuery);
    const isBuiltinExplicitGroup = explicitGroupId !== null && builtinGroupIds.has(explicitGroupId);
    const isGenericExtensionListingQuery = EXTERNAL_MCP_LISTING_QUERIES.has(normalizedQuery);
    const requiresRemoteCatalog = Boolean(options.remoteExtensions)
      && !isBuiltinExactTool
      && !isBuiltinExplicitGroup
      && !builtinAliasedGroup;

    const remoteDescriptors = new Map<string, RemoteMcpToolDescriptor>();
    const remoteGroupsById = new Map<string, { id: string; summary: string; aliases: string[]; tools: string[] }>();
    let activeRemoteBinding: RemoteMcpExtensionInvokeBinding | undefined;
    let revokedByCatalogFailure = false;
    let discoverySuperseded = false;
    let discoveryAclAborted = false;

    // Sequence ALL selection-changing queries on this connection (including local-first
    // built-in selections) BEFORE any async await so an older in-flight remote lookup
    // can never overwrite a newer built-in selection or invoke a stale fallbackCall.
    // Reserved generic listing queries are deterministically preview-only unless the
    // caller explicitly passes `activate: true` or `fallbackCall`.
    const isPureGenericPreview = isGenericExtensionListingQuery && !fallbackCall && activate !== true;
    const mySelectionSeq = (activate !== false && !isPureGenericPreview) ? ++latestSelectionSeq : 0;
    const myCatalogSeq = requiresRemoteCatalog ? ++latestCatalogSeq : 0;

    if (requiresRemoteCatalog && options.remoteExtensions) {
      let turnOutcome: 'ok' | 'denied' | 'stale' = 'ok';
      if (options.remoteExtensions.refreshTurnActor) {
        const res = await options.remoteExtensions.refreshTurnActor().catch(() => 'denied' as const);
        turnOutcome = res === true || res === 'ok' ? 'ok' : res === 'stale' ? 'stale' : 'denied';
      }
      if (turnOutcome === 'ok' && syncRemoteStateBeforeRequest()) {
        revokedByCatalogFailure = true;
      }
      const startAclGen = aclGeneration;
      const startAclSel = resolveAclSelector();
      aclTracker.onActorSelected(startAclSel);
      const startAclSnap = aclTracker.snapshot();

      const rawCatalog = turnOutcome === 'ok'
        ? await options.remoteExtensions.list().catch(() => null)
        : null;
      const latestAclSel = resolveAclSelector();

      const isSuperseded = (mySelectionSeq > 0 && mySelectionSeq !== latestSelectionSeq)
        || (myCatalogSeq > 0 && myCatalogSeq !== latestCatalogSeq);
      const aclChanged = turnOutcome === 'denied'
        || aclGeneration !== startAclGen
        || aclTracker.hasChangedSince(startAclSnap);

      if (isSuperseded) {
        // Out-of-order or actor-superseded response: ONLY discard this stale attempt.
        // Never revoke a newer active catalog or actor's tools.
        discoverySuperseded = true;
        if (aclChanged) discoveryAclAborted = true;
        for (const [name, desc] of latestRemoteDescriptors) remoteDescriptors.set(name, desc);
        for (const [gid, grp] of latestRemoteGroupsById) {
          remoteGroupsById.set(gid, { ...grp, aliases: [...grp.aliases], tools: [...grp.tools] });
        }
      } else if (turnOutcome === 'stale') {
        discoverySuperseded = true;
      } else if (aclChanged) {
        // Latest request saw mid-flight ACL invalidation/denial: revoke any remote tools and discard.
        discoveryAclAborted = true;
        if (revokeAllRemoteTools(false)) {
          revokedByCatalogFailure = true;
        }
      } else {
        const remoteCatalog = normalizeRemoteListOutcome(rawCatalog);
        if (!remoteCatalog) {
          if (revokeAllRemoteTools(false)) {
            revokedByCatalogFailure = true;
          }
        } else {
          lastObservedActorKey = latestAclSel?.actorUserId ?? '';
          if (rawCatalog && typeof rawCatalog === 'object' && 'status' in rawCatalog && rawCatalog.status === 'ok') {
            activeRemoteBinding = {
              ...(rawCatalog.catalogGeneration !== undefined ? { catalogGeneration: rawCatalog.catalogGeneration } : {}),
              ...(rawCatalog.partitionKey !== undefined ? { partitionKey: rawCatalog.partitionKey } : {}),
            };
          }
          const groupMetaMap = new Map(
            (remoteCatalog.groups ?? []).map((group) => [group.id, group]),
          );
          for (const desc of remoteCatalog.tools) {
            if (!desc || typeof desc.name !== 'string') continue;
            const name = desc.name.trim();
            const lower = name.toLowerCase();
            if (
              !name
              || name === MCP_TOOL_DISCOVERY_NAME
              || builtinToolNames.has(name)
              || builtinToolNames.has(lower)
              || RETIRED_SUPERVISION_MCP_TOOL_SET.has(lower)
            ) {
              continue;
            }
            remoteDescriptors.set(name, { ...desc, name });
            const gid = normalizeExternalMcpGroupId(desc.groupId);
            if (!builtinGroupIds.has(gid)) {
              const declaredGroup = groupMetaMap.get(gid);
              const existingGroup = remoteGroupsById.get(gid) ?? {
                id: gid,
                summary: declaredGroup?.summary ?? desc.groupSummary ?? `Remote MCP extension group: ${gid}`,
                aliases: [...(declaredGroup?.aliases ?? desc.groupAliases ?? [])],
                tools: [],
              };
              if (!existingGroup.tools.includes(name)) existingGroup.tools.push(name);
              remoteGroupsById.set(gid, existingGroup);
            }
          }
          latestRemoteDescriptors.clear();
          for (const [name, desc] of remoteDescriptors) latestRemoteDescriptors.set(name, desc);
          latestRemoteGroupsById.clear();
          for (const [gid, grp] of remoteGroupsById) {
            latestRemoteGroupsById.set(gid, { ...grp, aliases: [...grp.aliases], tools: [...grp.tools] });
          }
          for (const [existingName, existingTool] of [...remoteTools.entries()]) {
            const nextDesc = remoteDescriptors.get(existingName);
            const nextFingerprint = nextDesc
              ? computeRemoteToolFingerprint(nextDesc)
              : null;
            if (!nextDesc || remoteToolFingerprints.get(existingName) !== nextFingerprint) {
              if (removeRemoteToolRegistration(existingName, existingTool)) {
                revokedByCatalogFailure = true;
              }
            }
          }
        }
      }
    } else if (options.remoteExtensions) {
      if (syncRemoteStateBeforeRequest()) {
        revokedByCatalogFailure = true;
      }
      if (activate === false) {
        // Previewing a built-in target does not clear previously cached remote metadata.
        for (const [name, desc] of latestRemoteDescriptors) remoteDescriptors.set(name, desc);
        for (const [gid, grp] of latestRemoteGroupsById) {
          remoteGroupsById.set(gid, { ...grp, aliases: [...grp.aliases], tools: [...grp.tools] });
        }
      }
    }

    let sentRevokedNotification = false;
    const notifyRevokedOnce = (): void => {
      if (revokedByCatalogFailure && !sentRevokedNotification) {
        sentRevokedNotification = true;
        catalogGeneration += 1;
        server.sendToolListChanged();
      }
    };

    const allGroups: readonly McpToolGroupDefinition[] = [
      ...MCP_TOOL_GROUPS,
      ...remoteGroupsById.values(),
    ];

    if (explicitGroupId !== null && !allGroups.some((group) => group.id === explicitGroupId)) {
      notifyRevokedOnce();
      const result = {
        status: MCP_TOOL_DISCOVERY_STATUS.ERROR,
        reason: MCP_TOOL_DISCOVERY_REASON.VALIDATION_FAILED,
        error: `unknown MCP tool group: ${explicitGroupId || '(empty)'}`,
      };
      return { structuredContent: result, content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: true };
    }
    const aliasedGroup = explicitGroupId === null
      ? (builtinAliasedGroup ?? allGroups.find((group) => group.aliases?.some(
          (alias) => normalizeGroupAlias(alias) === normalizedGroupAlias,
        )) ?? null)
      : null;

    const previewCatalog = new Map<string, { description: string; searchText: string }>();
    const canonicalNameByLower = new Map<string, string>();
    for (const [name, tool] of tools) {
      const description = tool.description ?? '';
      previewCatalog.set(name, { description, searchText: description });
      canonicalNameByLower.set(name.toLowerCase(), name);
    }
    const groupTargetTextById = new Map<string, string[]>();
    for (const [name, desc] of remoteDescriptors) {
      const targetText = remoteTargetSearchText(desc.targetMachines);
      const gid = normalizeExternalMcpGroupId(desc.groupId);
      const groupMeta = remoteGroupsById.get(gid);
      if (targetText) {
        const list = groupTargetTextById.get(gid) ?? [];
        list.push(targetText);
        groupTargetTextById.set(gid, list);
      }
      // Refresh searchText even for already-registered remote tools so node IDs,
      // host names, source IDs, server IDs, and declared groups[].summary remain
      // searchable both before and after activation (built-ins stay excluded above).
      const description = desc.description ?? previewCatalog.get(name)?.description ?? '';
      const searchText = [
        description,
        groupMeta?.summary ?? desc.groupSummary ?? '',
        (groupMeta?.aliases ?? desc.groupAliases ?? []).join(' '),
        targetText,
      ].filter(Boolean).join(' ');
      previewCatalog.set(name, { description, searchText });
      canonicalNameByLower.set(name.toLowerCase(), name);
    }

    const exactPreviewName = canonicalNameByLower.get(normalizedQuery);
    const candidates = exactPreviewName
      ? [[exactPreviewName, previewCatalog.get(exactPreviewName)!] as const]
      : [...previewCatalog.entries()];
    const matches = isPureGenericPreview
      ? []
      : candidates
          .map(([name, entry]) => ({
            name,
            description: compactDescription(entry.description),
            score: matchScore(normalizedQuery, name, entry.searchText),
          }))
          .filter((match) => match.score > 0)
          .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
          .slice(0, MCP_TOOL_DISCOVERY_LIMITS.RESULTS);

    const allRemoteGroupsSorted = isPureGenericPreview
      ? [...remoteGroupsById.values()].sort((left, right) => left.id.localeCompare(right.id))
      : [];
    const groupMatches = isPureGenericPreview
      ? allRemoteGroupsSorted
          .slice(0, EXTERNAL_MCP_HINT_MAX_GROUPS)
          .map((group) => ({ group, score: 100 }))
      : allGroups
          .map((group) => {
            const targetText = (groupTargetTextById.get(group.id) ?? []).join(' ');
            const searchable = `${group.summary} ${(group.aliases ?? []).join(' ')} ${targetText}`.trim();
            return {
              group,
              score: explicitGroupId === group.id
                ? 100
                : group === aliasedGroup
                  ? 100
                  : matchScore(normalizedQuery, group.id, searchable),
            };
          })
          .filter((match) => match.score > 0)
          .sort((left, right) => right.score - left.score || left.group.id.localeCompare(right.group.id));

    const shouldPublish = activate !== false
      && !isPureGenericPreview
      && !discoverySuperseded
      && (!discoveryAclAborted || !fallbackCall);
    // Free-text discovery is preview-only except for an exact, predeclared
    // group alias. Publication remains limited to one canonical exact tool or
    // one bounded group; arbitrary phrases can never become a long-tail wildcard.
    const exactToolName = exactPreviewName ?? null;
    const exactGroup = explicitGroupId === null
      ? aliasedGroup
      : allGroups.find((group) => group.id === explicitGroupId) ?? null;
    const publishedNames = exactToolName
      ? [exactToolName]
      : exactGroup
        ? exactGroup.tools.filter((name) => previewCatalog.has(name))
        : [];
    const publishedGroupIds = exactGroup && publishedNames.length > 0 ? [exactGroup.id] : [];

    const ensureRemoteProxyRegistered = (toolName: string): { registered: boolean; changed: boolean } => {
      if (!options.remoteExtensions) return { registered: false, changed: false };
      const desc = remoteDescriptors.get(toolName);
      if (!desc) return { registered: false, changed: false };
      const rawSchema = normalizeRemoteSchema(desc);
      const boundTargetMachines = normalizeTargetMachinesForBinding(desc.targetMachines);
      const nextFingerprint = computeRemoteToolFingerprint(desc);
      const nextActorKey = resolveAclSelector()?.actorUserId ?? '';
      const boundBinding = activeRemoteBinding ? Object.freeze({ ...activeRemoteBinding }) : undefined;
      const existingEntry = remoteEntries.get(toolName);
      if (tools.has(toolName)) {
        const bindingMatches = existingEntry
          && existingEntry.fingerprint === nextFingerprint
          && existingEntry.actorKey === nextActorKey
          && existingEntry.binding?.catalogGeneration === boundBinding?.catalogGeneration
          && existingEntry.binding?.partitionKey === boundBinding?.partitionKey;
        if (bindingMatches) return { registered: true, changed: false };
        const staleTool = existingEntry?.tool ?? tools.get(toolName)!;
        if (remoteTools.has(toolName)) {
          removeRemoteToolRegistration(toolName, staleTool);
        } else {
          staleTool.remove();
          tools.delete(toolName);
        }
      }
      // Build per-target validators for heterogeneous multi-node schemas BEFORE compiling the
      // top-level schema so invalid target schemas never leak or preserve a stale registration.
      let targetValidators: Map<string, ReturnType<AjvJsonSchemaValidator['getValidator']>> | undefined;
      if (boundTargetMachines?.some((target) => target.inputSchema !== undefined)) {
        targetValidators = new Map();
        for (const target of boundTargetMachines) {
          const tSchema = target.inputSchema ?? rawSchema;
          const compiledTarget = tryCompileRemoteValidator(tSchema, `${desc.name}@${target.serverId}`);
          if (!compiledTarget) {
            return { registered: false, changed: Boolean(existingEntry) };
          }
          targetValidators.set(target.serverId, compiledTarget);
        }
      }
      const validator = tryCompileRemoteValidator(rawSchema, desc.name);
      if (!validator) {
        return { registered: false, changed: Boolean(existingEntry) };
      }
      const registerDynamic = server.registerTool.bind(server) as unknown as (
        name: string,
        config: { description?: string; inputSchema?: z.ZodTypeAny },
        cb: (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>,
      ) => RegisteredTool;
      let registeredRemote!: RegisteredTool;
      const entry: RegisteredRemoteEntry = Object.freeze({
        get tool() {
          return registeredRemote;
        },
        name: desc.name,
        fingerprint: nextFingerprint,
        ...(boundBinding ? { binding: boundBinding } : {}),
        ...(boundTargetMachines ? { targetMachines: boundTargetMachines } : {}),
        ...(targetValidators ? { targetValidators } : {}),
        actorKey: nextActorKey,
      });
      const serverWithNotify = server as unknown as { sendToolListChanged?: () => void };
      const origSendToolListChanged = serverWithNotify.sendToolListChanged;
      if (typeof origSendToolListChanged === 'function') {
        serverWithNotify.sendToolListChanged = () => {};
      }
      try {
        registeredRemote = registerDynamic(desc.name, {
          description: desc.description,
          inputSchema: z.record(z.string(), z.unknown()),
        }, async (args, callbackExtra): Promise<CallToolResult> => {
          const lock = (callbackExtra as { [REMOTE_INVOCATION_LOCK_SYMBOL]?: LockedRemoteInvocation } | undefined)
            ?.[REMOTE_INVOCATION_LOCK_SYMBOL];
          if (!lock || lock.tool !== registeredRemote || lock.entry !== entry || !isLockedInvocationCurrent(lock)) {
            return discoveryError(`remote extension tool ${desc.name} invocation is no longer current`);
          }
          const argRecord = args && typeof args === 'object' && !Array.isArray(args)
            ? args
            : {};
          const resolvedTarget = resolveRemoteTargetServerId(
            desc.name,
            lock.entry.targetMachines,
            argRecord,
          );
          if (!resolvedTarget.ok) {
            return discoveryError(resolvedTarget.error);
          }
          const immutableBinding: RemoteMcpExtensionInvokeBinding = {
            ...(lock.entry.binding?.catalogGeneration !== undefined
              ? { catalogGeneration: lock.entry.binding.catalogGeneration }
              : {}),
            ...(lock.entry.binding?.partitionKey !== undefined
              ? { partitionKey: lock.entry.binding.partitionKey }
              : {}),
            selectionGeneration: lock.selectionGeneration,
            isCurrent: () => isLockedInvocationCurrent(lock),
          };
          const resp = await options.remoteExtensions!.invoke(
            {
              toolName: desc.name,
              arguments: argRecord,
              ...(resolvedTarget.targetServerId ? { targetServerId: resolvedTarget.targetServerId } : {}),
            },
            immutableBinding,
          );
          return {
            content: appendStructuredContentTextBlock(resp.content, resp.structuredContent),
            ...(resp.structuredContent !== undefined ? { structuredContent: resp.structuredContent } : {}),
            ...(resp.isError !== undefined ? { isError: resp.isError } : {}),
          };
        });
      } finally {
        if (typeof origSendToolListChanged === 'function') {
          serverWithNotify.sendToolListChanged = origSendToolListChanged;
        }
      }
      registeredRemote.enabled = staticFullCatalog;
      tools.set(desc.name, registeredRemote);
      remoteTools.set(desc.name, registeredRemote);
      remoteEntries.set(desc.name, entry);
      remoteToolFingerprints.set(desc.name, nextFingerprint);
      remoteRawSchemas.set(desc.name, rawSchema);
      remoteValidators.set(desc.name, validator);
      return { registered: true, changed: true };
    };

    let remoteRegistrationChanged = false;
    if (shouldPublish) {
      const failedRemoteNames = new Set<string>();
      for (const name of publishedNames) {
        if (remoteDescriptors.has(name)) {
          const reg = ensureRemoteProxyRegistered(name);
          if (reg.changed) remoteRegistrationChanged = true;
          if (!reg.registered) {
            failedRemoteNames.add(name);
            revokedByCatalogFailure = true;
          }
        }
      }
      if (failedRemoteNames.size > 0) {
        for (let i = publishedNames.length - 1; i >= 0; i -= 1) {
          if (failedRemoteNames.has(publishedNames[i]!)) {
            publishedNames.splice(i, 1);
          }
        }
      }
      if (!staticFullCatalog || publishedNames.length > 0) {
        remoteSelectionGeneration += 1;
      }
    }

    if (shouldPublish && !staticFullCatalog) {
      const nextPublished = new Set(publishedNames);
      for (const [name, tool] of tools) {
        const shouldBeEnabled = nextPublished.has(name) || isDefaultActiveMcpTool(name);
        if (tool.enabled !== shouldBeEnabled) {
          tool.enabled = shouldBeEnabled;
        }
      }
      publicationSeq += 1;
      if (publishedNames.length > 0 || revokedByCatalogFailure || remoteRegistrationChanged) {
        sentRevokedNotification = true;
        catalogGeneration += 1;
        server.sendToolListChanged();
      }
    } else if (remoteRegistrationChanged) {
      sentRevokedNotification = true;
      catalogGeneration += 1;
      server.sendToolListChanged();
    } else {
      notifyRevokedOnce();
    }

    const publishedRemoteNames = shouldPublish
      ? publishedNames.filter((name) => remoteTools.has(name))
      : [];
    const publishedSelectionQuery = exactGroup && publishedNames.length > 0
      ? `${MCP_TOOL_GROUP_QUERY_PREFIX}${exactGroup.id}`
      : (exactToolName ?? null);
    const committedPublicationSeq = shouldPublish && !staticFullCatalog ? publicationSeq : null;
    const attachPublishedMeta = <T extends { [key: string]: unknown }>(payload: T): T => {
      if (!shouldPublish || staticFullCatalog || process.env[IMCODES_MEMORY_MCP_BACKEND_ENV] !== '1') {
        return payload;
      }
      const existingMeta = payload._meta && typeof payload._meta === 'object' && !Array.isArray(payload._meta)
        ? (payload._meta as Record<string, unknown>)
        : {};
      return {
        ...payload,
        _meta: {
          ...existingMeta,
          imcodesPublishedQuery: publishedSelectionQuery,
          imcodesPublishedSeq: committedPublicationSeq,
          imcodesPublishedRemoteTools: publishedRemoteNames,
        },
      };
    };

    if (fallbackCall) {
      if (discoveryAclAborted) {
        return discoveryError('ACL invalidated during discovery; fallbackCall rejected');
      }
      if (discoverySuperseded) {
        return discoveryError('concurrent discovery request superseded; retry fallbackCall');
      }
      const fallbackName = typeof fallbackCall.name === 'string' ? fallbackCall.name.trim() : '';
      if (RETIRED_SUPERVISION_MCP_TOOL_SET.has(fallbackName.toLowerCase())) {
        return attachPublishedMeta(discoveryError(RETIRED_SUPERVISION_MCP_MESSAGE));
      }
      const fallbackArguments = fallbackCall.arguments === undefined
        ? {}
        : fallbackCall.arguments;
      const fallbackKeys = Object.keys(fallbackCall);
      const exactTool = tools.get(fallbackName);
      if (!shouldPublish
        || normalizedQuery !== fallbackName.toLowerCase()
        || !exactTool
        || !publishedNames.includes(fallbackName)
        || !exactTool.enabled
        || fallbackKeys.some((key) => key !== 'name' && key !== 'arguments')
        || !fallbackKeys.includes('name')
        || typeof fallbackArguments !== 'object'
        || fallbackArguments === null
        || Array.isArray(fallbackArguments)) {
        return attachPublishedMeta(discoveryError('fallbackCall requires one exact registered tool query with activation enabled'));
      }
      logger.info({ wrapper: MCP_TOOL_DISCOVERY_NAME, target: fallbackName }, 'MCP exact fallback invocation');
      return attachPublishedMeta(
        await invokeRegisteredToolUnified(fallbackName, exactTool, fallbackArguments, extra, 'fallback'),
      );
    }

    const result = {
      status: MCP_TOOL_DISCOVERY_STATUS.OK,
      query,
      matches: matches.map((match) => ({
        name: match.name,
        description: match.description,
        active: true,
        published: tools.get(match.name)?.enabled === true,
        direct: tools.get(match.name)?.enabled === true,
        ...(match.name === exactToolName
          ? {
              fallbackContract: {
                query: match.name,
                name: match.name,
                inputSchema: tools.has(match.name)
                  ? registeredInputSchema(tools.get(match.name)!, remoteRawSchemas.get(match.name))
                  : (remoteDescriptors.get(match.name)?.inputSchema ?? EMPTY_OBJECT_JSON_SCHEMA),
              },
            }
          : {}),
      })),
      groups: groupMatches.map(({ group }) => {
        const registeredTools = group.tools.filter((name) => previewCatalog.has(name));
        const previewTools = isPureGenericPreview
          ? registeredTools.slice(0, EXTERNAL_MCP_PREVIEW_MAX_TOOLS_PER_GROUP)
          : registeredTools;
        const toolsTruncated = isPureGenericPreview && registeredTools.length > EXTERNAL_MCP_PREVIEW_MAX_TOOLS_PER_GROUP;
        return {
          id: group.id,
          name: group.id,
          selector: `${MCP_TOOL_GROUP_QUERY_PREFIX}${group.id}`,
          summary: isPureGenericPreview
            ? sanitizeExternalMcpHintText(group.summary, EXTERNAL_MCP_HINT_MAX_SUMMARY_CHARS)
            : group.summary,
          toolCount: registeredTools.length,
          tools: previewTools,
          ...(toolsTruncated ? { truncated: true } : {}),
          active: registeredTools.length > 0,
          published: registeredTools.length > 0
            && registeredTools.every((name) => tools.get(name)?.enabled === true),
          direct: registeredTools.length > 0
            && registeredTools.every((name) => tools.get(name)?.enabled === true),
        };
      }),
      ...(isPureGenericPreview && allRemoteGroupsSorted.length > EXTERNAL_MCP_HINT_MAX_GROUPS
        ? { totalGroups: allRemoteGroupsSorted.length, truncated: true }
        : isPureGenericPreview
          ? { totalGroups: allRemoteGroupsSorted.length }
          : {}),
      activatedGroups: shouldPublish ? publishedGroupIds : [],
      activated: shouldPublish ? publishedNames : [],
      publishedGroups: shouldPublish ? publishedGroupIds : [],
      published: shouldPublish ? publishedNames : [],
      catalogGeneration,
    };
    return attachPublishedMeta({ structuredContent: result, content: [{ type: 'text' as const, text: JSON.stringify(result) }] });
  });

  // Override tools/list & tools/call after discoveryTool registration so remote extensions expose
  // their verbatim upstream JSON Schema and both direct + fallback calls validate through one handler.
  const allToolsSnapshot = (): Array<[string, RegisteredTool]> => {
    const registeredMap = registeredToolsRecord();
    if (registeredMap && typeof registeredMap === 'object') {
      return Object.entries(registeredMap);
    }
    return [...tools.entries(), [MCP_TOOL_DISCOVERY_NAME, discoveryTool]];
  };

  lowLevelServer?.setRequestHandler?.(ListToolsRequestSchema, async () => {
    await verifyPublishedRemoteActorAndAcl();
    return {
      tools: allToolsSnapshot()
        .filter(([, tool]) => tool.enabled)
        .map(([name, tool]) => {
          const rawRemote = remoteRawSchemas.get(name);
          const inputSchema = rawRemote
            ? rawRemote
            : (() => {
                const obj = normalizeObjectSchema(tool.inputSchema);
                return obj
                  ? toJsonSchemaCompat(obj, { strictUnions: true, pipeStrategy: 'input' })
                  : EMPTY_OBJECT_JSON_SCHEMA;
              })();
          const toolMeta = remoteTools.has(name) && process.env[IMCODES_MEMORY_MCP_BACKEND_ENV] === '1'
            ? {
                ...(tool._meta && typeof tool._meta === 'object' && !Array.isArray(tool._meta) ? tool._meta : {}),
                imcodesRemoteExtension: true,
              }
            : tool._meta;
          const toolDefinition: Record<string, unknown> = {
            name,
            title: tool.title,
            description: tool.description,
            inputSchema,
            annotations: tool.annotations,
            execution: tool.execution,
            _meta: toolMeta,
          };
          if (tool.outputSchema) {
            const obj = normalizeObjectSchema(tool.outputSchema);
            if (obj) {
              toolDefinition.outputSchema = toJsonSchemaCompat(obj, { strictUnions: true, pipeStrategy: 'output' });
            }
          }
          return toolDefinition;
        }),
    };
  });

  lowLevelServer?.setRequestHandler?.(CallToolRequestSchema, async (request, extra) => {
    try {
      const toolName = request.params.name;
      await verifyPublishedRemoteActorAndAcl();
      const registeredMap = registeredToolsRecord();
      const tool = registeredMap?.[toolName]
        ?? (toolName === MCP_TOOL_DISCOVERY_NAME ? discoveryTool : tools.get(toolName))
        ?? options.hiddenCompatTools?.get(toolName);
      if (!tool) {
        throw new McpError(ErrorCode.InvalidParams, `Tool ${toolName} not found`);
      }
      return await invokeRegisteredToolUnified(toolName, tool, request.params.arguments, extra, 'direct');
    } catch (error) {
      if (error instanceof McpError && error.code === ErrorCode.UrlElicitationRequired) {
        throw error;
      }
      return {
        content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      };
    }
  });

  return discoveryTool;
}
