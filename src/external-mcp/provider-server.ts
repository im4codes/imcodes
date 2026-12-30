import { chmod, lstat } from 'node:fs/promises';
import * as net from 'node:net';
import {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_GROUP_ID_PATTERN,
  EXTERNAL_MCP_MAX_ERROR_LENGTH,
  EXTERNAL_MCP_MAX_RESULT_BYTES,
  EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE,
  EXTERNAL_MCP_PROTOCOL_VERSION,
  EXTERNAL_MCP_SOURCE_ID_PATTERN,
  EXTERNAL_MCP_TOOL_NAME_PATTERN,
  clampExternalMcpTimeoutMs,
  resolveExternalMcpAccessClass,
  validateExternalMcpJsonSchema,
  type ExternalMcpAccessClass,
  type ExternalMcpGroupMeta,
  type ExternalMcpToolEntry,
} from '../../shared/external-mcp.js';
import {
  EXTERNAL_MCP_LOCAL_METHOD,
  EXTERNAL_MCP_MAX_CONCURRENT_INVOKES,
  EXTERNAL_MCP_MAX_REQUEST_BYTES,
  isValidExternalMcpLocalRpcId,
  normalizeExternalMcpInputSchema,
  resolveExternalMcpDescriptorPath,
  resolveExternalMcpDir,
  resolveExternalMcpEndpoint,
  validateExternalMcpDescriptor,
  type ExternalMcpDescriptor,
} from '../../shared/external-mcp-local.js';
import {
  normalizeRemoteMcpExtensionInvokeResponse,
  type RemoteMcpExtensionInvokeResponse,
} from '../../shared/mcp-extensions.js';
import {
  ensureSecureExternalMcpDir,
  getCurrentUnixUid,
  unlinkIfNotSymlink,
  writeAtomicSecureFile,
} from './fs-security.js';

export interface ExternalMcpToolCallContext {
  toolName: string;
  arguments: Record<string, unknown>;
  timeoutMs: number;
  signal: AbortSignal;
}

export type ExternalMcpToolHandler = (
  args: Record<string, unknown>,
  context: ExternalMcpToolCallContext,
) => Promise<RemoteMcpExtensionInvokeResponse | string | Record<string, unknown>>
  | RemoteMcpExtensionInvokeResponse
  | string
  | Record<string, unknown>;

export interface ExternalMcpProviderToolDefinition {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  accessClass?: ExternalMcpAccessClass;
  handler: ExternalMcpToolHandler;
}

export interface ExternalMcpProviderOptions {
  sourceId: string;
  groupId: string;
  groupSummary: string;
  groupAliases?: string[];
  tools: ExternalMcpProviderToolDefinition[];
  /** Override the canonical discovery directory (defaults to `resolveExternalMcpDir()`). */
  dir?: string;
  /** Optional hook called when `stop()` finishes closing IPC resources. */
  onClose?: () => void | Promise<void>;
}

export interface ExternalMcpProviderHandle {
  readonly sourceId: string;
  readonly groupId: string;
  readonly dir: string;
  readonly endpoint: string;
  readonly descriptorPath: string;
  readonly tools: readonly ExternalMcpToolEntry[];
  /** Replace the advertised tool list dynamically without restarting the IPC socket. */
  updateTools: (tools: ExternalMcpProviderToolDefinition[]) => void;
  /** Close the IPC listener and remove the descriptor and Unix socket cleanly. */
  stop: () => Promise<void>;
}

const utf8Encoder = new TextEncoder();

function byteLen(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function coerceToolResult(raw: unknown): RemoteMcpExtensionInvokeResponse {
  if (typeof raw === 'string') {
    return { content: [{ type: 'text', text: raw }] };
  }
  const normalized = normalizeRemoteMcpExtensionInvokeResponse(raw);
  if (normalized.ok) {
    return normalized.value;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return {
      content: [{ type: 'text', text: JSON.stringify(raw) }],
      structuredContent: raw as Record<string, unknown>,
    };
  }
  return { content: [{ type: 'text', text: String(raw ?? '') }] };
}

function validateProviderTools(
  rawTools: readonly ExternalMcpProviderToolDefinition[],
): { entries: ExternalMcpToolEntry[]; handlers: Map<string, ExternalMcpToolHandler> } {
  if (rawTools.length > EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE) {
    throw new Error(`external_mcp_too_many_tools:${rawTools.length}`);
  }
  const entries: ExternalMcpToolEntry[] = [];
  const handlers = new Map<string, ExternalMcpToolHandler>();
  for (const def of rawTools) {
    if (!EXTERNAL_MCP_TOOL_NAME_PATTERN.test(def.name)) {
      throw new Error(`external_mcp_invalid_tool_name:${def.name}`);
    }
    if (handlers.has(def.name)) {
      throw new Error(`external_mcp_duplicate_tool_name:${def.name}`);
    }
    if (typeof def.description !== 'string' || !def.description.trim()) {
      throw new Error(`external_mcp_invalid_tool_description:${def.name}`);
    }
    if (typeof def.handler !== 'function') {
      throw new Error(`external_mcp_missing_tool_handler:${def.name}`);
    }
    const normalizedSchema = normalizeExternalMcpInputSchema(def.inputSchema);
    const schemaCheck = validateExternalMcpJsonSchema(normalizedSchema, true);
    if (!schemaCheck.ok) {
      throw new Error(`${schemaCheck.error}:${def.name}`);
    }
    const accessClass = def.accessClass === undefined
      ? EXTERNAL_MCP_ACCESS_CLASS.EXECUTE
      : resolveExternalMcpAccessClass(def.accessClass);
    entries.push({
      name: def.name,
      description: def.description.trim(),
      inputSchema: schemaCheck.value,
      accessClass,
    });
    handlers.set(def.name, def.handler);
  }
  return { entries, handlers };
}

function formatErrorPayload(id: string, message: string): string {
  const safeError = (message.trim() || 'external_mcp_error').slice(0, EXTERNAL_MCP_MAX_ERROR_LENGTH);
  return `${JSON.stringify({
    version: EXTERNAL_MCP_PROTOCOL_VERSION,
    id,
    ok: false,
    error: safeError,
  })}\n`;
}

function formatSuccessPayload(id: string, result: unknown): string {
  const line = `${JSON.stringify({
    version: EXTERNAL_MCP_PROTOCOL_VERSION,
    id,
    ok: true,
    result,
  })}\n`;
  if (byteLen(line) > EXTERNAL_MCP_MAX_RESULT_BYTES) {
    return formatErrorPayload(id, 'result_too_large');
  }
  return line;
}

/**
 * Start a reusable local External MCP v1 IPC provider server.
 *
 * Publishes `<dir>/<sourceId>.json` and listens on the derived local IPC endpoint
 * (`\\.\pipe\imcodes-ext-mcp-<sourceId>` on Windows, `<dir>/<sourceId>.sock` on Unix).
 * Works identically with both controlled nodes (`imcodes-edge`) and local FULL daemons.
 */
export async function createExternalMcpProvider(
  options: ExternalMcpProviderOptions,
): Promise<ExternalMcpProviderHandle> {
  if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(options.sourceId)) {
    throw new Error('descriptor_invalid_source_id');
  }
  if (!EXTERNAL_MCP_GROUP_ID_PATTERN.test(options.groupId)) {
    throw new Error('descriptor_invalid_group_id');
  }

  const resolvedDir = options.dir
    ? options.dir
    : resolveExternalMcpDir();
  if (!resolvedDir) {
    throw new Error('external_mcp_discovery_disabled');
  }

  const descriptorCandidate: ExternalMcpDescriptor = {
    version: EXTERNAL_MCP_PROTOCOL_VERSION,
    sourceId: options.sourceId,
    pid: process.pid,
    groupId: options.groupId,
    groupSummary: options.groupSummary,
    ...(options.groupAliases && options.groupAliases.length > 0
      ? { groupAliases: options.groupAliases }
      : {}),
  };
  const validDescriptor = validateExternalMcpDescriptor(descriptorCandidate);
  if (!validDescriptor.ok) {
    throw new Error(validDescriptor.error);
  }
  const descriptor = validDescriptor.value;

  let { entries: toolEntries, handlers: toolHandlers } = validateProviderTools(options.tools);

  const dir = await ensureSecureExternalMcpDir(resolvedDir);
  const descriptorPath = resolveExternalMcpDescriptorPath(dir, descriptor.sourceId);
  const endpoint = resolveExternalMcpEndpoint(dir, descriptor.sourceId);
  if (!descriptorPath || !endpoint) {
    throw new Error('external_mcp_endpoint_derivation_failed');
  }

  // On Unix, clear a stale socket strictly if it is a non-symlink socket owned by this UID.
  if (process.platform !== 'win32') {
    try {
      const st = await lstat(endpoint);
      if (st.isSymbolicLink() || !st.isSocket()) {
        throw new Error('external_mcp_socket_path_insecure');
      }
      const uid = getCurrentUnixUid();
      if (uid !== null && st.uid !== uid) {
        throw new Error('external_mcp_socket_wrong_owner');
      }
      await unlinkIfNotSymlink(endpoint, 'socket');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') throw err;
    }
  }

  let activeInvokes = 0;
  let stopped = false;
  const inflightControllers = new Set<AbortController>();
  const sockets = new Set<net.Socket>();

  const buildGroupMeta = (): ExternalMcpGroupMeta => ({
    id: descriptor.groupId,
    summary: descriptor.groupSummary,
    ...(descriptor.groupAliases ? { aliases: descriptor.groupAliases } : {}),
  });

  const handleRequestLine = async (line: string): Promise<string> => {
    if (byteLen(line) > EXTERNAL_MCP_MAX_REQUEST_BYTES) {
      return formatErrorPayload('unknown', 'request_too_large');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return formatErrorPayload('unknown', 'invalid_json');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return formatErrorPayload('unknown', 'invalid_request');
    }
    const obj = parsed as Record<string, unknown>;
    const id = isValidExternalMcpLocalRpcId(obj.id) ? obj.id : 'unknown';
    if (obj.version !== EXTERNAL_MCP_PROTOCOL_VERSION) {
      return formatErrorPayload(id, 'unsupported_version');
    }
    if (id === 'unknown') {
      return formatErrorPayload(id, 'invalid_id');
    }

    if (obj.method === EXTERNAL_MCP_LOCAL_METHOD.TOOLS_LIST) {
      return formatSuccessPayload(id, {
        group: buildGroupMeta(),
        tools: toolEntries,
      });
    }

    if (obj.method === EXTERNAL_MCP_LOCAL_METHOD.TOOLS_CALL) {
      const params = obj.params;
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        return formatErrorPayload(id, 'invalid_params');
      }
      const p = params as Record<string, unknown>;
      const toolName = typeof p.toolName === 'string' ? p.toolName : '';
      if (!EXTERNAL_MCP_TOOL_NAME_PATTERN.test(toolName)) {
        return formatErrorPayload(id, 'invalid_tool_name');
      }
      const handler = toolHandlers.get(toolName);
      if (!handler) {
        return formatErrorPayload(id, 'tool_not_found');
      }
      const args = p.arguments === undefined ? {} : p.arguments;
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return formatErrorPayload(id, 'invalid_arguments');
      }
      if (activeInvokes >= EXTERNAL_MCP_MAX_CONCURRENT_INVOKES) {
        return formatErrorPayload(id, 'too_many_concurrent_invokes');
      }

      const timeoutMs = clampExternalMcpTimeoutMs(p.timeoutMs);
      const controller = new AbortController();
      inflightControllers.add(controller);
      activeInvokes += 1;
      let timer: NodeJS.Timeout | null = null;
      try {
        const result = await new Promise<RemoteMcpExtensionInvokeResponse>((resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort(new Error('tool_call_timeout'));
            reject(new Error('tool_call_timeout'));
          }, timeoutMs);
          timer.unref?.();
          Promise.resolve(
            handler(args as Record<string, unknown>, {
              toolName,
              arguments: args as Record<string, unknown>,
              timeoutMs,
              signal: controller.signal,
            }),
          ).then(
            (value) => resolve(coerceToolResult(value)),
            (err) => reject(err),
          );
        });
        return formatSuccessPayload(id, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return formatErrorPayload(id, message);
      } finally {
        if (timer) clearTimeout(timer);
        inflightControllers.delete(controller);
        activeInvokes = Math.max(0, activeInvokes - 1);
      }
    }

    return formatErrorPayload(id, 'unsupported_method');
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    let buffer = '';
    let queue: Promise<void> = Promise.resolve();

    const writeSafe = (payload: string) => {
      if (!socket.destroyed && socket.writable) {
        try {
          socket.write(payload);
        } catch {
          // Ignore write failures on disconnected clients.
        }
      }
    };

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (byteLen(buffer) > EXTERNAL_MCP_MAX_REQUEST_BYTES + 1 && !buffer.includes('\n')) {
        writeSafe(formatErrorPayload('unknown', 'request_too_large'));
        socket.destroy();
        buffer = '';
        return;
      }
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx).replace(/\r$/, '');
        buffer = buffer.slice(newlineIdx + 1);
        if (!line.trim()) continue;
        queue = queue.then(async () => {
          const reply = await handleRequestLine(line);
          writeSafe(reply);
        }).catch(() => {
          writeSafe(formatErrorPayload('unknown', 'internal_error'));
        });
      }
    });

    socket.on('error', () => {
      // Ignore transient client disconnect errors.
    });
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(endpoint);
  });

  if (process.platform !== 'win32') {
    try {
      await chmod(endpoint, 0o600);
    } catch {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await unlinkIfNotSymlink(endpoint, 'socket');
      throw new Error('external_mcp_socket_chmod_failed');
    }
  }

  try {
    await writeAtomicSecureFile(descriptorPath, `${JSON.stringify(descriptor)}\n`);
  } catch (err) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (process.platform !== 'win32') {
      await unlinkIfNotSymlink(endpoint, 'socket');
    }
    throw err;
  }

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    for (const controller of inflightControllers) {
      try { controller.abort(new Error('provider_stopped')); } catch { /* ignore */ }
    }
    inflightControllers.clear();
    await unlinkIfNotSymlink(descriptorPath, 'file');
    for (const socket of sockets) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    sockets.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    if (process.platform !== 'win32') {
      await unlinkIfNotSymlink(endpoint, 'socket');
    }
    await options.onClose?.();
  };

  return {
    sourceId: descriptor.sourceId,
    groupId: descriptor.groupId,
    dir,
    endpoint,
    descriptorPath,
    get tools(): readonly ExternalMcpToolEntry[] {
      return toolEntries;
    },
    updateTools: (nextTools: ExternalMcpProviderToolDefinition[]) => {
      const validated = validateProviderTools(nextTools);
      toolEntries = validated.entries;
      toolHandlers = validated.handlers;
    },
    stop,
  };
}
