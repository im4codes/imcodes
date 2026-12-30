import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_DEFAULT_TIMEOUT_MS,
  EXTERNAL_MCP_MAX_DESCRIPTION_LENGTH,
  EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE,
  EXTERNAL_MCP_TOOL_NAME_PATTERN,
  clampExternalMcpTimeoutMs,
  validateExternalMcpJsonSchema,
  type ExternalMcpAccessClass,
} from '../../shared/external-mcp.js';
import {
  EXTERNAL_MCP_TRANSPORT,
  normalizeExternalMcpInputSchema,
  normalizeExternalMcpToolName,
  sanitizeUtf16Text,
  type ExternalMcpRegistration,
  type ExternalMcpTransportConfig,
} from '../../shared/external-mcp-local.js';
import {
  normalizeRemoteMcpExtensionInvokeResponse,
  type RemoteMcpExtensionInvokeResponse,
} from '../../shared/mcp-extensions.js';
import {
  createExternalMcpProvider,
  type ExternalMcpProviderHandle,
  type ExternalMcpProviderToolDefinition,
} from './provider-server.js';

export interface StandardMcpExternalBridgeOptions {
  sourceId: string;
  groupId: string;
  groupSummary: string;
  groupAliases?: string[];
  transport: ExternalMcpTransportConfig;
  accessClass?: ExternalMcpAccessClass;
  timeoutMs?: number;
  dir?: string;
  /** Optional prefix applied when upstream tool names need normalization/namespacing. */
  toolNamePrefix?: string;
  /** Client name advertised during MCP `initialize`. Defaults to `imcodes-external-mcp-bridge`. */
  clientName?: string;
  /** Client version advertised during MCP `initialize`. Defaults to `1.0.0`. */
  clientVersion?: string;
  /** Automatically withdraw tools and reconnect with backoff if upstream disconnects (default: true). */
  autoReconnect?: boolean;
  /** Initial reconnect backoff in ms (default: 1000). */
  reconnectInitialDelayMs?: number;
  /** Maximum reconnect backoff in ms (default: 30000). */
  reconnectMaxDelayMs?: number;
  /** Optional callback fired when upstream disconnects and tools are withdrawn. */
  onDisconnected?: () => void;
  /** Optional callback fired after upstream reconnects and tools are restored. */
  onReconnected?: () => void;
}

export interface StandardMcpExternalBridgeHandle extends ExternalMcpProviderHandle {
  readonly transportType: ExternalMcpTransportConfig['type'];
  readonly toolNameMap: ReadonlyMap<string, string>;
  readonly connected: boolean;
  /** Re-query upstream `tools/list` (all pages) and refresh the advertised IPC catalog in place. */
  refreshTools: () => Promise<void>;
}

const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
const MAX_LIST_PAGES = 64;

function buildStdioEnv(extraEnv?: Record<string, string>): Record<string, string> {
  const base = getDefaultEnvironment();
  if (!extraEnv) return base;
  return { ...base, ...extraEnv };
}

function createUpstreamTransport(config: ExternalMcpTransportConfig): StdioClientTransport | StreamableHTTPClientTransport {
  if (config.type === EXTERNAL_MCP_TRANSPORT.STDIO) {
    const transport = new StdioClientTransport({
      command: config.command,
      ...(config.args ? { args: [...config.args] } : {}),
      env: buildStdioEnv(config.env),
      ...(config.cwd ? { cwd: config.cwd } : {}),
      // Never inherit raw child stderr into daemon/CLI logs (could echo secrets).
      stderr: 'pipe',
    });
    const stderrStream = transport.stderr as unknown as NodeJS.ReadableStream | null;
    if (stderrStream && typeof stderrStream.resume === 'function') {
      stderrStream.on('data', () => {
        // Drain and discard raw stderr to prevent backpressure deadlocks and secret leakage.
      });
      stderrStream.resume();
    }
    return transport;
  }
  const url = new URL(config.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('registration_invalid_url_protocol');
  }
  return new StreamableHTTPClientTransport(url, {
    ...(config.headers && Object.keys(config.headers).length > 0
      ? { requestInit: { headers: { ...config.headers } } }
      : {}),
  });
}

function pickUniqueExternalToolName(
  rawName: string,
  used: Set<string>,
  prefix?: string,
): string {
  const base = normalizeExternalMcpToolName(rawName, prefix);
  if (EXTERNAL_MCP_TOOL_NAME_PATTERN.test(base) && !used.has(base)) {
    return base;
  }
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const tail = `_${suffix}`;
    const candidate = `${base.slice(0, 64 - tail.length).replace(/_+$/, '')}${tail}`;
    if (EXTERNAL_MCP_TOOL_NAME_PATTERN.test(candidate) && !used.has(candidate)) {
      return candidate;
    }
  }
  return base;
}

function mapUpstreamToolResult(raw: unknown): RemoteMcpExtensionInvokeResponse {
  const normalized = normalizeRemoteMcpExtensionInvokeResponse(raw);
  if (normalized.ok) return normalized.value;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const rawContent = Array.isArray(obj.content) ? obj.content : [];
    const safeContent: Array<{ type: 'text'; text: string }> = [];
    for (const block of rawContent) {
      if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
        const text = (block as { text?: unknown }).text;
        if (typeof text === 'string') {
          safeContent.push({ type: 'text', text });
        }
      }
    }
    const structuredContent =
      obj.structuredContent && typeof obj.structuredContent === 'object' && !Array.isArray(obj.structuredContent)
        ? obj.structuredContent as Record<string, unknown>
        : undefined;
    if (safeContent.length > 0 || structuredContent) {
      return {
        content: safeContent.length > 0 ? safeContent : [{ type: 'text', text: JSON.stringify(structuredContent) }],
        ...(structuredContent ? { structuredContent } : {}),
        ...(obj.isError === true ? { isError: true } : {}),
      };
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(obj) }],
      ...(obj.isError === true ? { isError: true } : {}),
    };
  }
  return { content: [{ type: 'text', text: String(raw ?? '') }] };
}

/**
 * Bridge ANY standard MCP server (stdio or Streamable HTTP) into a local External MCP v1 IPC provider.
 * Supports full `nextCursor` pagination, registration timeout enforcement, secret-safe stdio env/stderr
 * isolation, and automatic disconnect withdrawal + exponential-backoff reconnect.
 */
export async function createStandardMcpExternalBridge(
  options: StandardMcpExternalBridgeOptions,
): Promise<StandardMcpExternalBridgeHandle> {
  const defaultAccessClass = options.accessClass ?? EXTERNAL_MCP_ACCESS_CLASS.EXECUTE;
  const defaultTimeoutMs = clampExternalMcpTimeoutMs(options.timeoutMs ?? EXTERNAL_MCP_DEFAULT_TIMEOUT_MS);
  const autoReconnect = options.autoReconnect ?? true;
  const reconnectInitialDelayMs = Math.max(50, options.reconnectInitialDelayMs ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS);
  const reconnectMaxDelayMs = Math.max(reconnectInitialDelayMs, options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS);

  const toolNameMap = new Map<string, string>();
  let activeClient: Client | null = null;
  let activeTransport: StdioClientTransport | StreamableHTTPClientTransport | null = null;
  let provider: ExternalMcpProviderHandle | null = null;
  let connected = false;
  let initialized = false;
  let closed = false;
  let connectionEpoch = 0;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectDelayMs = reconnectInitialDelayMs;

  const listAllTools = async (
    client: Client,
    epoch: number,
  ): Promise<{ defs: ExternalMcpProviderToolDefinition[]; map: Map<string, string> }> => {
    const deadline = Date.now() + defaultTimeoutMs;
    const seenCursors = new Set<string>();
    const nextMap = new Map<string, string>();
    const defs: ExternalMcpProviderToolDefinition[] = [];
    const used = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      if (defs.length >= EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE) break;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error('tools_list_timeout');
      }
      const listed = await client.listTools(
        cursor ? { cursor } : undefined,
        { timeout: remainingMs },
      );
      const rawTools = Array.isArray(listed?.tools) ? listed.tools : [];
      for (const tool of rawTools) {
        if (defs.length >= EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE) break;
        const upstreamName = typeof tool?.name === 'string' ? tool.name.trim() : '';
        if (!upstreamName) continue;
        const normalizedSchema = normalizeExternalMcpInputSchema(tool.inputSchema);
        const schemaCheck = validateExternalMcpJsonSchema(normalizedSchema, true);
        if (!schemaCheck.ok) {
          continue;
        }
        const externalName = pickUniqueExternalToolName(upstreamName, used, options.toolNamePrefix);
        if (used.has(externalName) || !EXTERNAL_MCP_TOOL_NAME_PATTERN.test(externalName)) continue;
        used.add(externalName);
        nextMap.set(externalName, upstreamName);

        const rawDesc = typeof tool.description === 'string' && tool.description.trim()
          ? tool.description
          : upstreamName;
        const description = sanitizeUtf16Text(rawDesc, EXTERNAL_MCP_MAX_DESCRIPTION_LENGTH) || upstreamName;

        defs.push({
          name: externalName,
          description,
          inputSchema: schemaCheck.value,
          accessClass: defaultAccessClass,
          handler: async (args, context) => {
            if (closed || !connected || connectionEpoch !== epoch || activeClient !== client) {
              throw new Error('upstream_disconnected');
            }
            const requested = context.timeoutMs === undefined
              ? defaultTimeoutMs
              : clampExternalMcpTimeoutMs(context.timeoutMs);
            const effectiveTimeoutMs = Math.min(defaultTimeoutMs, requested);
            const result = await client.callTool(
              { name: upstreamName, arguments: args },
              undefined,
              { timeout: effectiveTimeoutMs, signal: context.signal },
            );
            return mapUpstreamToolResult(result);
          },
        });
      }

      const nextCursor = typeof listed?.nextCursor === 'string' && listed.nextCursor.length > 0
        ? listed.nextCursor
        : undefined;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return { defs, map: nextMap };
  };

  const applyToolTable = (defs: ExternalMcpProviderToolDefinition[], nextMap: Map<string, string>) => {
    toolNameMap.clear();
    for (const [ext, up] of nextMap) {
      toolNameMap.set(ext, up);
    }
    provider?.updateTools(defs);
  };

  const closeClientQuietly = async (
    client: Client | null,
    transport: StdioClientTransport | StreamableHTTPClientTransport | null,
  ) => {
    if (client) {
      client.onclose = undefined;
      try { await client.close(); } catch { /* ignore */ }
    }
    if (transport) {
      transport.onclose = undefined;
      try { await transport.close(); } catch { /* ignore */ }
    }
  };

  const scheduleReconnect = () => {
    if (closed || !initialized || !autoReconnect || reconnectTimer) return;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, reconnectMaxDelayMs);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (closed || !initialized) return;
      void connectUpstream(false).catch(() => {
        if (!closed && initialized) scheduleReconnect();
      });
    }, delay);
    reconnectTimer.unref?.();
  };

  const handleDisconnect = (epoch: number) => {
    if (closed || epoch !== connectionEpoch) return;
    const wasConnected = connected;
    connected = false;
    const staleClient = activeClient;
    const staleTransport = activeTransport;
    activeClient = null;
    activeTransport = null;
    toolNameMap.clear();
    provider?.updateTools([]);
    void closeClientQuietly(staleClient, staleTransport);
    if (wasConnected) {
      options.onDisconnected?.();
    }
    if (initialized) {
      scheduleReconnect();
    }
  };

  const connectUpstream = async (isInitial: boolean): Promise<ExternalMcpProviderToolDefinition[]> => {
    const epoch = ++connectionEpoch;
    const client = new Client(
      {
        name: options.clientName ?? 'imcodes-external-mcp-bridge',
        version: options.clientVersion ?? '1.0.0',
      },
      { capabilities: {} },
    );
    const transport = createUpstreamTransport(options.transport);

    const onClose = () => handleDisconnect(epoch);
    client.onclose = onClose;
    transport.onclose = onClose;

    try {
      await client.connect(transport, { timeout: defaultTimeoutMs });
      if (closed || epoch !== connectionEpoch) {
        await closeClientQuietly(client, transport);
        throw new Error('bridge_closed');
      }
      const { defs, map } = await listAllTools(client, epoch);
      if (closed || epoch !== connectionEpoch) {
        await closeClientQuietly(client, transport);
        throw new Error('bridge_closed');
      }
      activeClient = client;
      activeTransport = transport;
      connected = true;
      reconnectDelayMs = reconnectInitialDelayMs;
      if (!isInitial) {
        applyToolTable(defs, map);
        options.onReconnected?.();
      } else {
        toolNameMap.clear();
        for (const [ext, up] of map) toolNameMap.set(ext, up);
      }
      return defs;
    } catch (err) {
      if (epoch === connectionEpoch) {
        connectionEpoch += 1;
      }
      if (!initialized && reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      await closeClientQuietly(client, transport);
      throw err;
    }
  };

  try {
    const initialTools = await connectUpstream(true);
    const initialEpoch = connectionEpoch;
    const toolsToPublish = connected && connectionEpoch === initialEpoch && activeClient
      ? initialTools
      : [];
    provider = await createExternalMcpProvider({
      sourceId: options.sourceId,
      groupId: options.groupId,
      groupSummary: options.groupSummary,
      groupAliases: options.groupAliases,
      tools: toolsToPublish,
      timeoutMs: defaultTimeoutMs,
      dir: options.dir,
    });
    initialized = true;
    // If upstream disconnected while publishing IPC resources, withdraw stale tools synchronously
    // and now (with a valid closable handle in hand) start the single reconnect timer.
    if (!closed && (!connected || connectionEpoch !== initialEpoch || !activeClient)) {
      toolNameMap.clear();
      provider.updateTools([]);
      scheduleReconnect();
    }
  } catch (err) {
    closed = true;
    connectionEpoch += 1;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const clientToClose = activeClient;
    const transportToClose = activeTransport;
    activeClient = null;
    activeTransport = null;
    connected = false;
    await closeClientQuietly(clientToClose, transportToClose);
    throw err;
  }

  return {
    sourceId: provider.sourceId,
    groupId: provider.groupId,
    dir: provider.dir,
    endpoint: provider.endpoint,
    descriptorPath: provider.descriptorPath,
    transportType: options.transport.type,
    get connected() {
      return connected;
    },
    get tools() {
      return provider!.tools;
    },
    toolNameMap,
    updateTools: (tools) => provider!.updateTools(tools),
    refreshTools: async () => {
      if (closed || !connected || !activeClient) return;
      const client = activeClient;
      const epoch = connectionEpoch;
      const { defs, map } = await listAllTools(client, epoch);
      if (!closed && epoch === connectionEpoch && activeClient === client) {
        applyToolTable(defs, map);
      }
    },
    stop: async () => {
      if (closed) return;
      closed = true;
      connectionEpoch += 1;
      connected = false;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const clientToClose = activeClient;
      const transportToClose = activeTransport;
      activeClient = null;
      activeTransport = null;
      try {
        await provider!.stop();
      } finally {
        await closeClientQuietly(clientToClose, transportToClose);
      }
    },
  };
}

/** Convenience wrapper creating a bridge straight from a validated `ExternalMcpRegistration`. */
export async function createBridgeFromRegistration(
  registration: ExternalMcpRegistration,
  dir?: string,
  callbacks?: Pick<
    StandardMcpExternalBridgeOptions,
    'autoReconnect' | 'reconnectInitialDelayMs' | 'reconnectMaxDelayMs' | 'onDisconnected' | 'onReconnected'
  >,
): Promise<StandardMcpExternalBridgeHandle> {
  return createStandardMcpExternalBridge({
    sourceId: registration.sourceId,
    groupId: registration.groupId,
    groupSummary: registration.groupSummary,
    groupAliases: registration.groupAliases,
    transport: registration.transport,
    accessClass: registration.accessClass,
    timeoutMs: registration.timeoutMs,
    dir,
    ...callbacks,
  });
}
