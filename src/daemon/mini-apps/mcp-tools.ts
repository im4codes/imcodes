/**
 * Lazy MCP tool (`group:mini-apps`) for managing daemon-supervised local Mini-Apps.
 * Always delegates to the live daemon over authenticated loopback IPC (`/mini-apps/rpc`)
 * and denies participant turns fail-closed.
 */
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  MINI_APP_AI_INTEGRATION_HINT,
  MINI_APP_AI_INTEGRATION_PHRASE,
  MINI_APP_ERROR_CODE,
  MINI_APPS_LIMITS,
  MINI_APPS_MCP_ACTIONS,
  MINI_APPS_MCP_TOOL,
  MINI_APPS_PORT_RANGE,
  isValidMiniAppId,
} from '../../../shared/mini-apps.js';
import {
  LOCAL_PREVIEW_UI_ENTRY_HINT,
  LOCAL_PREVIEW_UI_ENTRY_PHRASE,
} from '../../../shared/local-preview-bookmarks.js';
import { HOOK_SESSION_CREDENTIAL_ERROR } from '../../../shared/hook-session-credential.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../../shared/mcp-error-sanitize.js';
import type { McpRuntimeCaller } from '../memory-mcp-caller.js';
import { callMiniAppsHookRpc, type MiniAppsRpcResponse } from './local-ipc.js';

export interface MiniAppsMcpToolDeps {
  /** Test seam overriding daemon hook IPC calls. */
  invokeRpc?: (request: Record<string, unknown>) => Promise<MiniAppsRpcResponse>;
  /** Optional `IMCODES_HOME` override for isolated test daemons. */
  authorityHome?: string;
  /** Live per-call participant-turn resolver (fails closed on true or error). */
  participantTurnRequired?: () => Promise<boolean>;
  /** Optional per-call hook credential resolver (used by HTTP MCP bridge). */
  resolveHookCredential?: () => string | undefined;
  /** Optional environment snapshot or resolver supplying `IMCODES_HOOK_CREDENTIAL`. */
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  /** Optional trusted in-process hook port resolver (used by HTTP MCP bridge). */
  resolveHookPort?: () => Promise<number | null>;
  /** Optional fetch implementation override (tests). */
  fetchImpl?: typeof fetch;
}

type ToolResult = Record<string, unknown>;
type ToolHandler = (input?: unknown) => Promise<ToolResult>;

const TOOL_DESCRIPTION = `Mini-Apps: ${LOCAL_PREVIEW_UI_ENTRY_PHRASE}; ${MINI_APP_AI_INTEGRATION_PHRASE}.`;

export const miniAppsMcpInputSchema = z.strictObject({
  action: z.enum(MINI_APPS_MCP_ACTIONS),
  appId: z.string().min(MINI_APPS_LIMITS.APP_ID_MIN_LEN).max(MINI_APPS_LIMITS.APP_ID_MAX_LEN).optional(),
  name: z.string().min(1).max(MINI_APPS_LIMITS.NAME_MAX_LEN).optional(),
  description: z.string().max(MINI_APPS_LIMITS.DESCRIPTION_MAX_LEN).optional(),
  version: z.string().min(1).max(MINI_APPS_LIMITS.VERSION_MAX_LEN).optional(),
  entry: z.string().min(1).max(256).optional(),
  port: z.number().int().min(MINI_APPS_PORT_RANGE.MIN).max(MINI_APPS_PORT_RANGE.MAX).optional(),
  healthPath: z.string().max(MINI_APPS_LIMITS.HTTP_PATH_MAX_LEN).optional(),
  schemaPath: z.string().max(MINI_APPS_LIMITS.HTTP_PATH_MAX_LEN).optional(),
  autoStart: z.boolean().optional(),
  startImmediately: z.boolean().optional(),
  env: z.record(z.string(), z.string()).optional(),
  files: z.record(z.string(), z.string()).optional(),
  bookmark: z.strictObject({
    enabled: z.boolean().optional(),
    pinned: z.boolean().optional(),
    path: z.string().max(512).optional(),
  }).optional(),
  lines: z.number().int().min(1).max(MINI_APPS_LIMITS.LOG_MAX_TAIL_LINES).optional(),
  outputPath: z.string().min(1).max(1024).optional(),
  keepBookmark: z.boolean().optional(),
  targetServerId: z.string().min(1).max(128).optional(),
  preserveData: z.boolean().optional(),
  pinned: z.boolean().optional(),
});

const ALLOWED_KEYS: ReadonlySet<string> = new Set(Object.keys(miniAppsMcpInputSchema.shape));
const ACTIONS_REQUIRING_APP_ID: ReadonlySet<string> = new Set(
  MINI_APPS_MCP_ACTIONS.filter((action) => action !== 'list'),
);
const ACTIONS_WITH_UI_ENTRY_HINT: ReadonlySet<string> = new Set([
  'create',
  'deploy_remote',
  'get',
  'list',
]);
const ACTIONS_WITH_AI_INTEGRATION_HINT: ReadonlySet<string> = new Set([
  'create',
  'schema',
  'get',
]);

function errorResult(reason: MCPErrorReason, message: string, code?: string): ToolResult {
  return {
    status: 'error',
    reason,
    ...(code ? { code } : {}),
    message: sanitizeMcpErrorMessage(message),
  };
}

function mapRpcErrorReason(code: string): MCPErrorReason {
  switch (code) {
    case 'invalid_app_id':
    case 'invalid_manifest':
    case 'invalid_path':
    case 'invalid_action':
    case MINI_APP_ERROR_CODE.INVALID_REQUEST:
    case 'invalid_env_key':
    case 'symlink_escape':
      return MCP_ERROR_REASONS.VALIDATION_FAILED;
    case 'scope_forbidden':
    case 'unauthorized':
      return MCP_ERROR_REASONS.SCOPE_FORBIDDEN;
    case HOOK_SESSION_CREDENTIAL_ERROR:
      return MCP_ERROR_REASONS.IDENTITY_REJECTED;
    default:
      return MCP_ERROR_REASONS.INTERNAL_ERROR;
  }
}

function toMcpCallResult(result: ToolResult): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result,
    ...(result.status === 'error' ? { isError: true } : {}),
  };
}

export function createMiniAppsMcpToolHandler(
  caller: McpRuntimeCaller,
  deps: MiniAppsMcpToolDeps = {},
): ToolHandler {
  return async (input?: unknown): Promise<ToolResult> => {
    try {
      if (caller.isParticipantTurn) {
        return errorResult(
          MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
          'mini-apps are owner-scoped and forbidden during participant turns',
        );
      }
      if (deps.participantTurnRequired) {
        let isParticipant = true;
        try {
          isParticipant = await deps.participantTurnRequired();
        } catch {
          isParticipant = true;
        }
        if (isParticipant) {
          return errorResult(
            MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
            'mini-apps are owner-scoped and forbidden during participant turns',
          );
        }
      }

      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return errorResult(MCP_ERROR_REASONS.VALIDATION_FAILED, 'input must be a JSON object');
      }
      const rawObj = input as Record<string, unknown>;
      for (const key of Object.keys(rawObj)) {
        if (!ALLOWED_KEYS.has(key)) {
          return errorResult(MCP_ERROR_REASONS.VALIDATION_FAILED, `unknown argument: ${key}`);
        }
      }

      const parsed = miniAppsMcpInputSchema.safeParse(rawObj);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        const pathLabel = firstIssue?.path.length ? `${firstIssue.path.join('.')}: ` : '';
        return errorResult(
          MCP_ERROR_REASONS.VALIDATION_FAILED,
          `${pathLabel}${firstIssue?.message ?? 'invalid arguments'}`,
        );
      }

      const args = parsed.data;
      if (ACTIONS_REQUIRING_APP_ID.has(args.action)) {
        if (!isValidMiniAppId(args.appId)) {
          return errorResult(
            MCP_ERROR_REASONS.VALIDATION_FAILED,
            `valid appId is required for action="${args.action}"`,
          );
        }
      }

      const request: Record<string, unknown> = { ...args };
      let response: MiniAppsRpcResponse;
      if (deps.invokeRpc) {
        response = await deps.invokeRpc(request);
      } else {
        const resolvedHookCredential = deps.resolveHookCredential
          ? deps.resolveHookCredential()
          : undefined;
        const resolvedEnv = typeof deps.env === 'function'
          ? deps.env()
          : deps.env;
        response = await callMiniAppsHookRpc(request, {
          ...(deps.authorityHome ? { home: deps.authorityHome } : {}),
          ...(caller.sessionName ? { sessionName: caller.sessionName } : {}),
          ...(resolvedHookCredential ? { hookCredential: resolvedHookCredential } : {}),
          ...(resolvedEnv ? { env: resolvedEnv } : {}),
          ...(deps.resolveHookPort ? { resolveHookPort: deps.resolveHookPort } : {}),
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        });
      }

      if (!response.ok) {
        return errorResult(mapRpcErrorReason(response.code), response.error, response.code);
      }
      const rest: Record<string, unknown> = { ...response };
      delete rest.ok;
      return {
        status: 'ok',
        ...rest,
        ...(ACTIONS_WITH_UI_ENTRY_HINT.has(args.action) ? { uiEntry: LOCAL_PREVIEW_UI_ENTRY_HINT } : {}),
        ...(ACTIONS_WITH_AI_INTEGRATION_HINT.has(args.action) ? { aiIntegration: MINI_APP_AI_INTEGRATION_HINT } : {}),
      };
    } catch (err) {
      return errorResult(
        MCP_ERROR_REASONS.INTERNAL_ERROR,
        err instanceof Error ? err.message : String(err),
      );
    }
  };
}

export function registerMiniAppsMcpTools(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: MiniAppsMcpToolDeps = {},
): ReadonlyMap<string, RegisteredTool> {
  const handler = createMiniAppsMcpToolHandler(caller, deps);
  const registered = new Map<string, RegisteredTool>();
  registered.set(
    MINI_APPS_MCP_TOOL,
    server.registerTool(
      MINI_APPS_MCP_TOOL,
      {
        description: TOOL_DESCRIPTION,
        inputSchema: miniAppsMcpInputSchema,
      },
      async (args: unknown) => toMcpCallResult(await handler(args)),
    ),
  );
  return registered;
}
