/**
 * Lazy MCP tool (`group:port-forwarding`) for managing synced Local Web Preview
 * bookmark cards (`local_preview_bookmarks_manage`).
 */

import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  LOCAL_PREVIEW_BOOKMARKS_API_PATH,
  LOCAL_PREVIEW_BOOKMARKS_LIMITS,
  LOCAL_PREVIEW_BOOKMARKS_MCP_TOOL,
  type LocalPreviewBookmark,
} from '../../shared/local-preview-bookmarks.js';
import { parseTcpTunnelPort } from '../../shared/local-tcp-tunnel.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import { daemonServerAuthHeaders } from '../../shared/daemon-server-auth.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import {
  DaemonSharedMachineAuthorityError,
  isSharedMachineAuthorityInvalidationResponse,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';

const DEFAULT_TIMEOUT_MS = 15_000;

export interface LocalPreviewBookmarksServerEndpoint {
  serverId: string;
  workerUrl: string;
  token: string;
}

export interface LocalPreviewBookmarksMcpClientOptions {
  /** When provided (even as `null`), skips the bound-credential lookup. */
  endpoint?: LocalPreviewBookmarksServerEndpoint | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
}

export interface LocalPreviewBookmarksMcpToolDeps {
  localPreviewBookmarksClientOptions?: LocalPreviewBookmarksMcpClientOptions;
}

type ToolResult = Record<string, unknown>;
type ToolHandler = (input?: unknown) => Promise<ToolResult>;

const TOOL_DESCRIPTION =
  'Save, list, or delete synced Local Web Preview bookmark cards (visible on user mobile and desktop apps). After deploying a local web app on a loopback port, call action="save" with title, port, and optional path to give the user a 1-tap launch card.';

export const localPreviewBookmarksMcpInputSchema = z.strictObject({
  action: z.enum(['list', 'save', 'delete']),
  id: z.string().min(1).max(LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_ID_CHARS).optional()
    .describe('Bookmark id (optional for save/delete).'),
  title: z.string().min(1).max(LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_TITLE_CHARS).optional()
    .describe('Short display title for the bookmark card.'),
  serverId: z.string().min(1).max(LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_SERVER_ID_CHARS).optional()
    .describe('Target server id. Defaults to the current daemon server when omitted.'),
  port: z.number().int().min(1).max(65_535).optional()
    .describe('Loopback TCP port (required for save, or delete without id).'),
  path: z.string().max(LOCAL_PREVIEW_BOOKMARKS_LIMITS.MAX_PATH_CHARS).optional()
    .describe('Initial path starting with "/". Defaults to "/".'),
  pinned: z.boolean().optional()
    .describe('Pin bookmark card to the top of the list.'),
});

function errorResult(reason: MCPErrorReason, message: string): ToolResult {
  return { status: 'error', reason, message: sanitizeMcpErrorMessage(message) };
}

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

function toMcpCallResult(result: ToolResult): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result,
    ...(result.status === 'error' ? { isError: true } : {}),
  };
}

function cleanBaseUrl(workerUrl: string): string {
  return workerUrl.replace(/\/+$/, '');
}

async function loadBoundEndpoint(): Promise<LocalPreviewBookmarksServerEndpoint | null> {
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    const creds = await loadCredentials();
    if (!creds?.serverId || !creds.workerUrl || !creds.token) return null;
    return { serverId: creds.serverId, workerUrl: creds.workerUrl, token: creds.token };
  } catch {
    return null;
  }
}

async function getEndpoint(
  options: LocalPreviewBookmarksMcpClientOptions,
): Promise<LocalPreviewBookmarksServerEndpoint | ToolResult> {
  const endpoint = options.endpoint !== undefined ? options.endpoint : await loadBoundEndpoint();
  if (!endpoint?.serverId || !endpoint.workerUrl || !endpoint.token) {
    return errorResult(
      MCP_ERROR_REASONS.IDENTITY_REJECTED,
      'local preview bookmarks MCP requires a bound daemon server credential',
    );
  }
  return endpoint;
}

async function parseJsonResponse(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function responseMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>;
    if (typeof rec.error === 'string') return rec.error;
    if (typeof rec.message === 'string') return rec.message;
    if (typeof rec.reason === 'string') return rec.reason;
  }
  return fallback;
}

function mapHttpFailure(status: number, body: unknown): ToolResult {
  if (status === 400) {
    return errorResult(MCP_ERROR_REASONS.VALIDATION_FAILED, responseMessage(body, 'invalid local preview bookmark request'));
  }
  if (status === 401 || status === 403) {
    return errorResult(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, responseMessage(body, `local preview bookmarks request forbidden (${status})`));
  }
  if (status === 404) {
    return errorResult(MCP_ERROR_REASONS.MACHINE_NOT_FOUND, responseMessage(body, 'target server not found'));
  }
  return errorResult(MCP_ERROR_REASONS.INTERNAL_ERROR, responseMessage(body, `local preview bookmarks request failed (${status})`));
}

function isEndpoint(value: LocalPreviewBookmarksServerEndpoint | ToolResult): value is LocalPreviewBookmarksServerEndpoint {
  return typeof value.serverId === 'string' && typeof value.workerUrl === 'string' && typeof value.token === 'string';
}

async function requestBookmarksApi(
  method: DaemonHttpMethod,
  options: LocalPreviewBookmarksMcpClientOptions,
  pathSuffix: string,
  payload?: Record<string, unknown>,
): Promise<ToolResult> {
  const endpoint = await getEndpoint(options);
  if (!isEndpoint(endpoint)) return endpoint;

  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  timer.unref?.();

  try {
    return await withSharedMachineAuthorityRetry<ToolResult>(
      {
        loadSharedMachineAuthority: options.loadSharedMachineAuthority,
        refreshSharedMachineAuthority: options.refreshSharedMachineAuthority,
      },
      async (authority) => {
        const hasBody = payload !== undefined && method !== 'GET';
        const headers = daemonServerAuthHeaders(
          { serverId: endpoint.serverId, token: endpoint.token, sharedMachineAuthority: authority },
          hasBody ? { 'Content-Type': 'application/json' } : undefined,
        );
        const url = daemonApiUrl(
          cleanBaseUrl(endpoint.workerUrl),
          method,
          `${LOCAL_PREVIEW_BOOKMARKS_API_PATH}${pathSuffix}`,
        );
        const res = await fetchImpl(url, {
          method,
          headers,
          ...(hasBody ? { body: JSON.stringify(payload) } : {}),
          signal: controller.signal,
        });
        const body = await parseJsonResponse(res);
        if (!res.ok) {
          return {
            result: mapHttpFailure(res.status, body),
            authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(res, body),
          };
        }
        const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
        return {
          result: {
            status: 'ok',
            ...(rec.bookmark ? { bookmark: rec.bookmark as LocalPreviewBookmark } : {}),
            ...(typeof rec.deleted === 'boolean' ? { deleted: rec.deleted } : {}),
            bookmarks: Array.isArray(rec.bookmarks) ? rec.bookmarks : [],
            revision: typeof rec.revision === 'number' ? rec.revision : 0,
          },
          authorityInvalidated: false,
        };
      },
    );
  } catch (err) {
    if (err instanceof DaemonSharedMachineAuthorityError) {
      return errorResult(MCP_ERROR_REASONS.SCOPE_FORBIDDEN, err.message);
    }
    return errorResult(MCP_ERROR_REASONS.INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}

export function createLocalPreviewBookmarksMcpToolHandler(
  caller: McpRuntimeCaller,
  deps: LocalPreviewBookmarksMcpToolDeps = {},
): ToolHandler {
  const options = deps.localPreviewBookmarksClientOptions ?? {};

  return async (input?: unknown): Promise<ToolResult> => {
    try {
      if (caller.isParticipantTurn) {
        return errorResult(
          MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
          'local preview bookmarks are owner-scoped and forbidden during participant turns',
        );
      }

      const args = asRecord(input);
      const allowed = new Set(['action', 'id', 'title', 'serverId', 'port', 'path', 'pinned']);
      for (const key of Object.keys(args)) {
        if (!allowed.has(key)) {
          return errorResult(MCP_ERROR_REASONS.VALIDATION_FAILED, `unknown argument: ${key}`);
        }
      }

      const action = typeof args.action === 'string' ? args.action.trim() : '';
      if (action !== 'list' && action !== 'save' && action !== 'delete') {
        return errorResult(MCP_ERROR_REASONS.VALIDATION_FAILED, 'action must be list, save, or delete');
      }

      const callerServerId = caller.serverId?.trim() || undefined;
      const requestedServerId = typeof args.serverId === 'string' && args.serverId.trim()
        ? args.serverId.trim()
        : undefined;

      if (action === 'list') {
        const query = requestedServerId ? `?serverId=${encodeURIComponent(requestedServerId)}` : '';
        return await requestBookmarksApi('GET', options, query);
      }

      if (action === 'save') {
        const port = parseTcpTunnelPort(args.port);
        if (port === null) {
          return errorResult(MCP_ERROR_REASONS.VALIDATION_FAILED, 'valid port (1-65535) is required for action="save"');
        }
        const effectiveServerId = requestedServerId ?? callerServerId;
        const payload: Record<string, unknown> = {
          port,
          ...(effectiveServerId ? { serverId: effectiveServerId } : {}),
          ...(typeof args.id === 'string' && args.id.trim() ? { id: args.id.trim() } : {}),
          ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
          ...(typeof args.path === 'string' ? { path: args.path } : {}),
          ...(typeof args.pinned === 'boolean' ? { pinned: args.pinned } : {}),
        };
        return await requestBookmarksApi('POST', options, '', payload);
      }

      // action === 'delete'
      const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined;
      if (id) {
        return await requestBookmarksApi('DELETE', options, `/${encodeURIComponent(id)}`);
      }
      const port = parseTcpTunnelPort(args.port);
      if (port === null) {
        return errorResult(MCP_ERROR_REASONS.VALIDATION_FAILED, 'id or valid port (1-65535) is required for action="delete"');
      }
      const effectiveServerId = requestedServerId ?? callerServerId;
      const deletePayload: Record<string, unknown> = {
        port,
        ...(effectiveServerId ? { serverId: effectiveServerId } : {}),
        ...(typeof args.path === 'string' ? { path: args.path } : {}),
      };
      return await requestBookmarksApi('DELETE', options, '', deletePayload);
    } catch (err) {
      return errorResult(
        MCP_ERROR_REASONS.INTERNAL_ERROR,
        err instanceof Error ? err.message : String(err),
      );
    }
  };
}

export function registerLocalPreviewBookmarksMcpTools(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: LocalPreviewBookmarksMcpToolDeps = {},
): ReadonlyMap<string, RegisteredTool> {
  const handler = createLocalPreviewBookmarksMcpToolHandler(caller, deps);
  const registered = new Map<string, RegisteredTool>();
  registered.set(
    LOCAL_PREVIEW_BOOKMARKS_MCP_TOOL,
    server.registerTool(
      LOCAL_PREVIEW_BOOKMARKS_MCP_TOOL,
      {
        description: TOOL_DESCRIPTION,
        inputSchema: localPreviewBookmarksMcpInputSchema,
      },
      async (args: unknown) => toMcpCallResult(await handler(args)),
    ),
  );
  return registered;
}
