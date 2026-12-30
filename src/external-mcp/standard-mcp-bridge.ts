import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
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
}

export interface StandardMcpExternalBridgeHandle extends ExternalMcpProviderHandle {
  readonly transportType: ExternalMcpTransportConfig['type'];
  readonly toolNameMap: ReadonlyMap<string, string>;
  /** Re-query upstream `tools/list` and refresh the advertised IPC catalog in place. */
  refreshTools: () => Promise<void>;
}

function buildStdioEnv(extraEnv?: Record<string, string>): Record<string, string> | undefined {
  if (!extraEnv || Object.keys(extraEnv).length === 0) {
    return undefined;
  }
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') {
      merged[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    merged[key] = value;
  }
  return merged;
}

function createUpstreamTransport(config: ExternalMcpTransportConfig): StdioClientTransport | StreamableHTTPClientTransport {
  if (config.type === EXTERNAL_MCP_TRANSPORT.STDIO) {
    const env = buildStdioEnv(config.env);
    return new StdioClientTransport({
      command: config.command,
      ...(config.args ? { args: [...config.args] } : {}),
      ...(env ? { env } : {}),
      ...(config.cwd ? { cwd: config.cwd } : {}),
    });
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
 * Works identically on both controlled nodes (`imcodes-edge`) and local FULL daemons.
 */
export async function createStandardMcpExternalBridge(
  options: StandardMcpExternalBridgeOptions,
): Promise<StandardMcpExternalBridgeHandle> {
  const defaultAccessClass = options.accessClass ?? EXTERNAL_MCP_ACCESS_CLASS.EXECUTE;
  const defaultTimeoutMs = clampExternalMcpTimeoutMs(options.timeoutMs ?? EXTERNAL_MCP_DEFAULT_TIMEOUT_MS);
  const client = new Client(
    {
      name: options.clientName ?? 'imcodes-external-mcp-bridge',
      version: options.clientVersion ?? '1.0.0',
    },
    { capabilities: {} },
  );
  const transport = createUpstreamTransport(options.transport);

  await client.connect(transport, { timeout: defaultTimeoutMs });

  const toolNameMap = new Map<string, string>();
  const buildProviderTools = async (): Promise<ExternalMcpProviderToolDefinition[]> => {
    const listed = await client.listTools(undefined, { timeout: defaultTimeoutMs });
    const rawTools = Array.isArray(listed?.tools) ? listed.tools : [];
    const nextMap = new Map<string, string>();
    const defs: ExternalMcpProviderToolDefinition[] = [];
    const used = new Set<string>();

    for (const tool of rawTools) {
      if (defs.length >= EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE) break;
      const upstreamName = typeof tool?.name === 'string' ? tool.name.trim() : '';
      if (!upstreamName) continue;
      const normalizedSchema = normalizeExternalMcpInputSchema(tool.inputSchema);
      const schemaCheck = validateExternalMcpJsonSchema(normalizedSchema, true);
      if (!schemaCheck.ok) {
        // Filter individual incompatible schemas without poisoning healthy sibling tools.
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
          const callTimeout = clampExternalMcpTimeoutMs(context.timeoutMs ?? defaultTimeoutMs);
          const result = await client.callTool(
            { name: upstreamName, arguments: args },
            undefined,
            { timeout: callTimeout, signal: context.signal },
          );
          return mapUpstreamToolResult(result);
        },
      });
    }

    toolNameMap.clear();
    for (const [ext, up] of nextMap) {
      toolNameMap.set(ext, up);
    }
    return defs;
  };

  let initialTools: ExternalMcpProviderToolDefinition[];
  try {
    initialTools = await buildProviderTools();
  } catch (err) {
    try { await client.close(); } catch { /* ignore */ }
    throw err;
  }

  let provider: ExternalMcpProviderHandle;
  try {
    provider = await createExternalMcpProvider({
      sourceId: options.sourceId,
      groupId: options.groupId,
      groupSummary: options.groupSummary,
      groupAliases: options.groupAliases,
      tools: initialTools,
      dir: options.dir,
    });
  } catch (err) {
    try { await client.close(); } catch { /* ignore */ }
    throw err;
  }

  let closed = false;
  return {
    sourceId: provider.sourceId,
    groupId: provider.groupId,
    dir: provider.dir,
    endpoint: provider.endpoint,
    descriptorPath: provider.descriptorPath,
    transportType: options.transport.type,
    get tools() {
      return provider.tools;
    },
    toolNameMap,
    updateTools: (tools) => provider.updateTools(tools),
    refreshTools: async () => {
      if (closed) return;
      const nextTools = await buildProviderTools();
      provider.updateTools(nextTools);
    },
    stop: async () => {
      if (closed) return;
      closed = true;
      try {
        await provider.stop();
      } finally {
        try {
          await client.close();
        } catch {
          // Ignore transport teardown errors.
        }
      }
    },
  };
}

/** Convenience wrapper creating a bridge straight from a validated `ExternalMcpRegistration`. */
export async function createBridgeFromRegistration(
  registration: ExternalMcpRegistration,
  dir?: string,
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
  });
}
