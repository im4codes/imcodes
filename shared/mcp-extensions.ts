import type { NodeRole } from './remote-exec.js';

export const MCP_EXTENSIONS_API_PATH = '/api/mcp/extensions';
export const MCP_EXTENSIONS_INVOKE_API_PATH = '/api/mcp/extensions/invoke';

export interface RemoteMcpToolDescriptor {
  name: string;
  groupId: string;
  groupSummary?: string;
  groupAliases?: string[];
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface RemoteMcpGroupDescriptor {
  id: string;
  summary: string;
  aliases?: string[];
}

export interface RemoteMcpExtensionCatalogResponse {
  groups: RemoteMcpGroupDescriptor[];
  tools: RemoteMcpToolDescriptor[];
}

export interface RemoteMcpExtensionInvokeRequest {
  toolName: string;
  arguments: Record<string, unknown>;
}

export interface RemoteMcpExtensionInvokeResponse {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface EnterprisePluginDaemonTokenRoute {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  roles: readonly NodeRole[];
}
