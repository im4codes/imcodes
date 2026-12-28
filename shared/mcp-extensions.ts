import type { NodeRole } from './remote-exec.js';
import { ATTACHMENT_INLINE_MIME_ALLOWLIST, normalizeAttachmentMime } from './attachment-delivery.js';

export const MCP_EXTENSIONS_API_PATH = '/api/mcp/extensions';
export const MCP_EXTENSIONS_INVOKE_API_PATH = '/api/mcp/extensions/invoke';

export const REMOTE_MCP_EXTENSION_MAX_CONTENT_BLOCKS = 32;
export const REMOTE_MCP_EXTENSION_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const REMOTE_MCP_EXTENSION_MAX_TOTAL_IMAGE_BYTES = 16 * 1024 * 1024;
export const REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS = 2 * 1024 * 1024;

export interface RemoteMcpToolTargetMachine {
  serverId: string;
  nodeId?: string;
  name?: string;
  sourceId: string;
  inputSchema?: Record<string, unknown>;
}

export interface RemoteMcpToolDescriptor {
  name: string;
  groupId: string;
  groupSummary?: string;
  groupAliases?: string[];
  description: string;
  inputSchema: Record<string, unknown>;
  targetMachines?: RemoteMcpToolTargetMachine[];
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
  targetServerId?: string;
}

export type RemoteMcpExtensionTextBlock = {
  type: 'text';
  text: string;
};

export type RemoteMcpExtensionImageBlock = {
  type: 'image';
  data: string;
  mimeType: string;
};

export type RemoteMcpExtensionContentBlock =
  | RemoteMcpExtensionTextBlock
  | RemoteMcpExtensionImageBlock;

export interface RemoteMcpExtensionInvokeResponse {
  content: RemoteMcpExtensionContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function decodedBase64ByteLength(normalized: string): number {
  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0;
  return Math.floor((normalized.length * 3) / 4) - padding;
}

export type NormalizeRemoteMcpInvokeResponseResult =
  | { ok: true; value: RemoteMcpExtensionInvokeResponse }
  | { ok: false; error: string; status: 413 | 502 };

export function normalizeRemoteMcpExtensionInvokeResponse(
  raw: unknown,
): NormalizeRemoteMcpInvokeResponseResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_extension_response', status: 502 };
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.content)) {
    return { ok: false, error: 'invalid_extension_response_content', status: 502 };
  }
  if (record.content.length > REMOTE_MCP_EXTENSION_MAX_CONTENT_BLOCKS) {
    return { ok: false, error: 'extension_response_too_many_blocks', status: 413 };
  }

  const content: RemoteMcpExtensionContentBlock[] = [];
  let totalImageBytes = 0;

  for (const item of record.content) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'invalid_extension_content_block', status: 502 };
    }
    const block = item as Record<string, unknown>;
    if (block.type === 'text') {
      if (typeof block.text !== 'string') {
        return { ok: false, error: 'invalid_extension_text_block', status: 502 };
      }
      if (block.text.length > REMOTE_MCP_EXTENSION_MAX_TEXT_CHARS) {
        return { ok: false, error: 'extension_response_text_too_large', status: 413 };
      }
      content.push({ type: 'text', text: block.text });
      continue;
    }
    if (block.type === 'image') {
      const bareMime = normalizeAttachmentMime(typeof block.mimeType === 'string' ? block.mimeType : null);
      if (!bareMime || !ATTACHMENT_INLINE_MIME_ALLOWLIST.includes(bareMime)) {
        return { ok: false, error: 'unsupported_extension_image_mime', status: 502 };
      }
      if (typeof block.data !== 'string') {
        return { ok: false, error: 'invalid_extension_image_data', status: 502 };
      }
      const normalizedData = block.data.replace(/\s+/g, '');
      if (
        normalizedData.length === 0
        || normalizedData.length % 4 !== 0
        || !BASE64_PATTERN.test(normalizedData)
      ) {
        return { ok: false, error: 'invalid_extension_image_base64', status: 502 };
      }
      const byteLength = decodedBase64ByteLength(normalizedData);
      if (byteLength <= 0) {
        return { ok: false, error: 'invalid_extension_image_empty', status: 502 };
      }
      if (byteLength > REMOTE_MCP_EXTENSION_MAX_IMAGE_BYTES) {
        return { ok: false, error: 'extension_image_too_large', status: 413 };
      }
      totalImageBytes += byteLength;
      if (totalImageBytes > REMOTE_MCP_EXTENSION_MAX_TOTAL_IMAGE_BYTES) {
        return { ok: false, error: 'extension_response_images_too_large', status: 413 };
      }
      content.push({ type: 'image', data: normalizedData, mimeType: bareMime });
      continue;
    }
    return { ok: false, error: 'unsupported_extension_content_type', status: 502 };
  }

  let structuredContent: Record<string, unknown> | undefined;
  if (record.structuredContent !== undefined) {
    if (!record.structuredContent || typeof record.structuredContent !== 'object' || Array.isArray(record.structuredContent)) {
      return { ok: false, error: 'invalid_extension_structured_content', status: 502 };
    }
    structuredContent = record.structuredContent as Record<string, unknown>;
  }

  let isError: boolean | undefined;
  if (record.isError !== undefined) {
    if (typeof record.isError !== 'boolean') {
      return { ok: false, error: 'invalid_extension_error_flag', status: 502 };
    }
    isError = record.isError;
  }

  return {
    ok: true,
    value: {
      content,
      ...(structuredContent !== undefined ? { structuredContent } : {}),
      ...(isError !== undefined ? { isError } : {}),
    },
  };
}

export interface EnterprisePluginDaemonTokenRoute {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  roles: readonly NodeRole[];
}
