import { randomBytes } from 'node:crypto';
import { chmod, link, lstat } from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_DEFAULT_TIMEOUT_MS,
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
  EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES,
  EXTERNAL_MCP_MAX_REQUEST_BYTES,
  isValidExternalMcpLocalRpcId,
  normalizeExternalMcpInputSchema,
  resolveExternalMcpDescriptorPath,
  resolveExternalMcpDir,
  resolveExternalMcpEndpoint,
  sanitizeExternalMcpErrorCode,
  validateExternalMcpDescriptor,
  type ExternalMcpDescriptor,
} from '../../shared/external-mcp-local.js';
import {
  normalizeRemoteMcpExtensionInvokeResponse,
  type RemoteMcpExtensionInvokeResponse,
} from '../../shared/mcp-extensions.js';
import { FS_READ_ERROR_CODES } from '../../shared/fs-read-error-codes.js';
import {
  ensureSecureExternalMcpDir,
  getCurrentUnixUid,
  getFileIdentity,
  isPidAliveOnHost,
  probeLocalIpcEndpointLive,
  readBoundedRegularFileNoFollow,
  unlinkIfMatchesIdentity,
  withCrossProcessEndpointLock,
  writeAtomicSecureFile,
  type FileIdentity,
} from './fs-security.js';
import { createBoundedNdjsonLineReader } from './ndjson-reader.js';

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
  /** Upper bound / default timeout in ms enforced for tool calls on this provider. */
  timeoutMs?: number;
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
const endpointLocks = new Map<string, Promise<void>>();

async function withEndpointLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = endpointLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  endpointLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (endpointLocks.get(key) === tail) {
      endpointLocks.delete(key);
    }
  }
}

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

/** Max UTF-8 bytes allowed in a Unix domain socket path (excluding trailing NUL byte). */
export function getMaxUnixSocketPathBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === 'linux' ? 107 : 103;
}

/**
 * Start a reusable local External MCP v1 IPC provider server.
 *
 * Publishes `<dir>/<sourceId>.json` and listens on the derived local IPC endpoint
 * (`\\.\pipe\imcodes-ext-mcp-<sourceId>` on Windows, `<dir>/<sourceId>.sock` on Unix).
 * Serializes binding per endpoint, refuses to steal live endpoints, recovers only confirmed
 * dead stale sockets, and removes only files matching this instance's exact `(dev, ino)`.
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

  const providerTimeoutMs = clampExternalMcpTimeoutMs(options.timeoutMs ?? EXTERNAL_MCP_DEFAULT_TIMEOUT_MS);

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
  const lockKey = `${dir}::${descriptor.sourceId}`;
  const lockPath = path.join(dir, `.${descriptor.sourceId}.lock`);
  const maxUnixSunPathBytes = getMaxUnixSocketPathBytes(process.platform);

  // Enforce platform sun_path UTF-8 byte limit on the public endpoint BEFORE creating any lock,
  // socket, or descriptor so callers never receive an unconnectable socket path.
  if (process.platform !== 'win32' && Buffer.byteLength(endpoint, 'utf8') > maxUnixSunPathBytes) {
    throw new Error('external_mcp_socket_path_too_long');
  }

  const pickPrivateSocketPath = (): string => {
    // `.abcd` (5 bytes) is always strictly shorter than the shortest valid `<sourceId>.sock` (6 bytes),
    // so whenever the public endpoint fits `maxUnixSunPathBytes`, a private socket path also fits.
    const candidates = [
      path.join(dir, `.${randomBytes(4).toString('hex')}.s`),
      path.join(dir, `.${randomBytes(2).toString('hex')}.s`),
      path.join(dir, `.${randomBytes(2).toString('hex')}`),
    ];
    for (const candidate of candidates) {
      if (Buffer.byteLength(candidate, 'utf8') <= maxUnixSunPathBytes) {
        return candidate;
      }
    }
    throw new Error('external_mcp_socket_path_too_long');
  };

  let activeInvokes = 0;
  let stopped = false;
  let ownedSocketIdentity: FileIdentity | null = null;
  let ownedDescriptorIdentity: FileIdentity | null = null;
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
      return formatErrorPayload('unknown', FS_READ_ERROR_CODES.INVALID_REQUEST);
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

      const requestedTimeoutMs = p.timeoutMs === undefined
        ? providerTimeoutMs
        : clampExternalMcpTimeoutMs(p.timeoutMs);
      const timeoutMs = Math.min(providerTimeoutMs, requestedTimeoutMs);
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
        return formatErrorPayload(id, sanitizeExternalMcpErrorCode(err, 'tool_call_failed'));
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
    const lineReader = createBoundedNdjsonLineReader(EXTERNAL_MCP_MAX_REQUEST_BYTES);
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

    socket.on('data', (chunk: Buffer) => {
      const { lines, overflowed } = lineReader.push(chunk);
      if (overflowed) {
        writeSafe(formatErrorPayload('unknown', 'request_too_large'));
        socket.destroy();
        return;
      }
      for (const line of lines) {
        queue = queue.then(async () => {
          const reply = await handleRequestLine(line);
          writeSafe(reply);
        }).catch(() => {
          writeSafe(formatErrorPayload('unknown', FS_READ_ERROR_CODES.INTERNAL_ERROR));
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

  await withEndpointLock(lockKey, async () => {
    const runBind = async () => {
      if (process.platform !== 'win32') {
        // Inspect existing endpoint BEFORE probing so we can verify identity equality
        // across probe -> unlink and avoid removing a socket freshly bound by another process.
        let stBefore: FileIdentity | null = null;
        try {
          const st = await lstat(endpoint, { bigint: true });
          if (st.isSymbolicLink() || !st.isSocket()) {
            throw new Error('external_mcp_socket_path_insecure');
          }
          const uid = getCurrentUnixUid();
          if (uid !== null && Number(st.uid) !== uid) {
            throw new Error('external_mcp_socket_wrong_owner');
          }
          stBefore = { dev: st.dev, ino: st.ino };
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT') throw err;
        }

        if (stBefore) {
          const liveProbe = await probeLocalIpcEndpointLive(endpoint);
          if (liveProbe === 'live' || liveProbe === 'unknown') {
            throw new Error('external_mcp_endpoint_already_in_use');
          }
          // Re-verify the exact same inode still sits at `endpoint` before removing it.
          const stAfter = await getFileIdentity(endpoint, 'socket');
          if (!stAfter || stAfter.dev !== stBefore.dev || stAfter.ino !== stBefore.ino) {
            throw new Error('external_mcp_endpoint_already_in_use');
          }
          await unlinkIfMatchesIdentity(endpoint, 'socket', stBefore);
        }

        // Bind libuv to an instance-exclusive short socket path in the same directory,
        // chmod 0o600 before publishing, and atomically publish via link(2) (never overwrites).
        // That way `server.close()` only ever unlinks `boundPrivatePath`, never a replacement at `endpoint`.
        const boundPrivatePath = pickPrivateSocketPath();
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
          server.listen(boundPrivatePath);
        });

        try {
          await chmod(boundPrivatePath, 0o600);
          ownedSocketIdentity = await getFileIdentity(boundPrivatePath, 'socket');
          if (!ownedSocketIdentity) {
            throw new Error('external_mcp_socket_identity_failed');
          }
        } catch {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          ownedSocketIdentity = null;
          throw new Error('external_mcp_socket_chmod_failed');
        }

        try {
          await link(boundPrivatePath, endpoint);
        } catch (err) {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          ownedSocketIdentity = null;
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'EEXIST') {
            throw new Error('external_mcp_endpoint_already_in_use');
          }
          throw err;
        }
      } else {
        // Reject if a live named pipe already owns this endpoint on Windows.
        const liveProbe = await probeLocalIpcEndpointLive(endpoint);
        if (liveProbe === 'live') {
          throw new Error('external_mcp_endpoint_already_in_use');
        }
        if (liveProbe === 'unknown') {
          const existingDesc = await readBoundedRegularFileNoFollow(descriptorPath, EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES, null);
          if (existingDesc.ok) {
            try {
              const valid = validateExternalMcpDescriptor(JSON.parse(existingDesc.bytes.toString('utf8')));
              if (valid.ok && valid.value.pid !== process.pid && isPidAliveOnHost(valid.value.pid)) {
                throw new Error('external_mcp_endpoint_already_in_use');
              }
            } catch (err) {
              if (err instanceof Error && err.message === 'external_mcp_endpoint_already_in_use') throw err;
            }
          }
        }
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
      }

      try {
        await writeAtomicSecureFile(descriptorPath, `${JSON.stringify(descriptor)}\n`);
        ownedDescriptorIdentity = await getFileIdentity(descriptorPath, 'file');
      } catch (err) {
        if (process.platform !== 'win32') {
          await unlinkIfMatchesIdentity(endpoint, 'socket', ownedSocketIdentity);
        }
        await new Promise<void>((resolve) => server.close(() => resolve()));
        ownedSocketIdentity = null;
        throw err;
      }
    };

    if (process.platform !== 'win32') {
      await withCrossProcessEndpointLock(lockPath, runBind);
    } else {
      await runBind();
    }
  });

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    for (const controller of inflightControllers) {
      try { controller.abort(new Error('provider_stopped')); } catch { /* ignore */ }
    }
    inflightControllers.clear();
    for (const socket of sockets) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    sockets.clear();
    await withEndpointLock(lockKey, async () => {
      const runCleanup = async () => {
        await unlinkIfMatchesIdentity(descriptorPath, 'file', ownedDescriptorIdentity);
        ownedDescriptorIdentity = null;
        if (process.platform !== 'win32') {
          // Remove the public symlink-free endpoint strictly if our exact inode still lives there.
          // Closing `server` below only unlinks `privateSocketPath`, never a replacement at `endpoint`.
          await unlinkIfMatchesIdentity(endpoint, 'socket', ownedSocketIdentity);
          ownedSocketIdentity = null;
        }
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      };
      if (process.platform !== 'win32') {
        await withCrossProcessEndpointLock(lockPath, runCleanup).catch(() => runCleanup());
      } else {
        await runCleanup();
      }
    });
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
