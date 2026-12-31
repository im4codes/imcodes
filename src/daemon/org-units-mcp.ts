import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ORG_UNIT_API_PATH,
  ORG_UNIT_BATCH_INIT_API_PATH,
  ORG_UNIT_BINDINGS_API_PATH,
  ORG_UNIT_BINDING_TARGET_TYPE_LIST,
  ORG_UNIT_DELETE_MODES,
  ORG_UNIT_KIND_LIST,
  ORG_UNIT_MCP_ACTIONS,
  ORG_UNIT_MCP_ACTION_LIST,
  ORG_UNIT_MCP_TOOL,
  ORG_UNIT_NAME_MAX_CHARS,
  ORG_UNIT_IDEMPOTENCY_KEY_MAX_CHARS,
  type OrgUnitTreeSnapshot,
} from '../../shared/org-units.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { sanitizeMcpErrorMessage } from '../../shared/mcp-error-sanitize.js';
import { daemonApiUrl, type DaemonHttpMethod } from '../../shared/daemon-token-routes.js';
import {
  dispatchOrgTask,
  listOrgDispatchesFromDaemon,
  reportOrgDispatch,
} from './org-dispatches-client.js';
import type { OrgDispatchPendingAckStore } from './org-dispatches-pending-store.js';
import type { McpRuntimeCaller } from './memory-mcp-caller.js';
import {
  isSharedMachineAuthorityInvalidationResponse,
  resolveDaemonServerAuthHeaders,
  withSharedMachineAuthorityRetry,
  type RefreshSharedMachineAuthorityFn,
} from './shared-machine-authority.js';

type ToolResult = Record<string, unknown>;

export interface OrgUnitsEndpoint {
  serverId: string;
  workerUrl: string;
  token: string;
}

export interface OrgUnitsClientOptions {
  endpoint?: OrgUnitsEndpoint | null;
  fetchImpl?: typeof fetch;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  callerSessionName?: string;
  resolveLocalOrgUnitsSnapshot?: () => OrgUnitTreeSnapshot | null;
  deliverLocalMessage?: (req: {
    target: string;
    message: string;
    idempotencyKey: string;
  }) => Promise<{ ok: boolean; status?: string; error?: string }>;
  deliverCollabMessage?: (req: {
    targetServer: string;
    targetServerId?: string;
    targetSession: string;
    message: string;
    idempotencyKey: string;
  }) => Promise<{ ok: boolean; status?: string; error?: string }>;
  autoDeliver?: boolean;
  pendingAckStore?: OrgDispatchPendingAckStore;
}

export interface OrgUnitsMcpToolDeps {
  orgUnitsClientOptions?: OrgUnitsClientOptions;
  provisionDepartment?: (args: Record<string, unknown>) => Promise<ToolResult>;
}

const orgUnitsBatchNodeSchema = z.strictObject({
  refId: z.string().min(1).max(128),
  parentRefId: z.string().min(1).max(128).nullable().optional(),
  kind: z.enum(ORG_UNIT_KIND_LIST as [string, ...string[]]),
  name: z.string().min(1).max(ORG_UNIT_NAME_MAX_CHARS),
  icon: z.string().max(32).nullable().optional(),
  sortOrder: z.number().int().optional(),
  identityContent: z.string().optional(),
  headServerId: z.string().nullable().optional(),
  headSessionKey: z.string().nullable().optional(),
  recommendedSpawnMain: z.boolean().optional(),
});

const orgUnitsManageSchema = z.strictObject({
  action: z.enum(ORG_UNIT_MCP_ACTION_LIST as [string, ...string[]]),
  id: z.string().min(1).optional(),
  parentId: z.string().nullable().optional(),
  kind: z.enum(ORG_UNIT_KIND_LIST as [string, ...string[]]).optional(),
  name: z.string().min(1).max(ORG_UNIT_NAME_MAX_CHARS).optional(),
  icon: z.string().max(32).nullable().optional(),
  sortOrder: z.number().int().optional(),
  headServerId: z.string().nullable().optional(),
  headSessionKey: z.string().nullable().optional(),
  identityContent: z.string().optional(),
  mode: z.enum([ORG_UNIT_DELETE_MODES.REPARENT, ORG_UNIT_DELETE_MODES.CASCADE]).optional(),
  targetType: z.enum(ORG_UNIT_BINDING_TARGET_TYPE_LIST as [string, ...string[]]).optional(),
  targetKey: z.string().min(1).optional(),
  unitId: z.string().nullable().optional(),
  idempotencyKey: z.string().min(1).max(ORG_UNIT_IDEMPOTENCY_KEY_MAX_CHARS).optional(),
  spawnMainSession: z.boolean().optional(),
  project: z.string().min(1).max(128).optional(),
  dir: z.string().max(512).optional(),
  agentType: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(128).optional(),
  effort: z.string().min(1).max(32).optional(),
  label: z.string().max(128).nullable().optional(),
  councilTemplateId: z.string().min(1).max(64).optional(),
  nodes: z.array(orgUnitsBatchNodeSchema).min(1).max(100).optional(),
  // Dispatch payload for `dispatch_task` / `report_dispatch` / `list_dispatches` (validated in handler & server).
  dispatch: z.unknown().optional(),
});

async function loadBoundEndpoint(): Promise<OrgUnitsEndpoint | null> {
  try {
    const { loadCredentials } = await import('../bind/bind-flow.js');
    const creds = await loadCredentials();
    if (!creds?.serverId || !creds.workerUrl || !creds.token) return null;
    return { serverId: creds.serverId, workerUrl: creds.workerUrl, token: creds.token };
  } catch {
    return null;
  }
}

async function resolveEndpoint(options: OrgUnitsClientOptions): Promise<OrgUnitsEndpoint | null> {
  if (options.endpoint !== undefined) return options.endpoint;
  return loadBoundEndpoint();
}

function buildStickyUrl(endpoint: OrgUnitsEndpoint, method: DaemonHttpMethod, path: string): string {
  const base = endpoint.workerUrl.replace(/\/+$/, '');
  const sep = path.includes('?') ? '&' : '?';
  return daemonApiUrl(base, method, `${path}${sep}serverId=${encodeURIComponent(endpoint.serverId)}`);
}

async function orgUnitsHttpRequest(
  method: DaemonHttpMethod,
  path: string,
  body: Record<string, unknown> | undefined,
  options: OrgUnitsClientOptions,
): Promise<ToolResult> {
  const endpoint = await resolveEndpoint(options);
  if (!endpoint?.serverId || !endpoint.workerUrl || !endpoint.token) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      message: 'org_units_manage requires a bound daemon server credential',
    };
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const url = buildStickyUrl(endpoint, method, path);

  try {
    return await withSharedMachineAuthorityRetry<ToolResult>(options, async (authority) => {
      const authHeaders = await resolveDaemonServerAuthHeaders(
        authority !== null || options.loadSharedMachineAuthority
          ? { ...endpoint, sharedMachineAuthority: authority }
          : endpoint,
      );
      const headers: Record<string, string> = {
        ...authHeaders,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      timer.unref?.();
      try {
        const res = await fetchFn(url, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: controller.signal,
        });
        const parsed = await res.json().catch(() => null) as Record<string, unknown> | null;
        if (!res.ok) {
          return {
            result: {
              status: 'error',
              reason: res.status === 400
                ? MCP_ERROR_REASONS.VALIDATION_FAILED
                : res.status === 401 || res.status === 403
                  ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
                  : MCP_ERROR_REASONS.INTERNAL_ERROR,
              ...(typeof parsed?.error === 'string' ? { errorCode: parsed.error } : {}),
              message: sanitizeMcpErrorMessage(
                typeof parsed?.error === 'string' ? parsed.error : `HTTP ${res.status}`,
              ),
            },
            authorityInvalidated: isSharedMachineAuthorityInvalidationResponse(res, parsed),
          };
        }
        return {
          result: { status: 'ok', ...(parsed ?? {}) },
          authorityInvalidated: false,
        };
      } finally {
        clearTimeout(timer);
      }
    });
  } catch (err) {
    return {
      status: 'error',
      reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
      message: sanitizeMcpErrorMessage(err instanceof Error ? err.message : String(err)),
    };
  }
}

function toCallResult(payload: ToolResult): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(payload.status === 'error' ? { isError: true } : {}),
  };
}

function validationError(message: string): ToolResult {
  return { status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED, message };
}

export async function invokeOrgUnitsManage(
  rawArgs: unknown,
  options: OrgUnitsClientOptions = {},
  deps: { provisionDepartment?: (args: Record<string, unknown>) => Promise<ToolResult> } = {},
): Promise<ToolResult> {
  const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? rawArgs
    : {}) as Record<string, unknown>;
  const action = args.action;

  switch (action) {
    case ORG_UNIT_MCP_ACTIONS.LIST:
      return orgUnitsHttpRequest('GET', ORG_UNIT_API_PATH, undefined, options);
    case ORG_UNIT_MCP_ACTIONS.CREATE: {
      if (!args.kind || !args.name) return validationError('kind and name are required');
      const body: Record<string, unknown> = { kind: args.kind, name: args.name };
      for (const key of ['parentId', 'icon', 'sortOrder', 'headServerId', 'headSessionKey', 'identityContent', 'idempotencyKey']) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return orgUnitsHttpRequest('POST', ORG_UNIT_API_PATH, body, options);
    }
    case ORG_UNIT_MCP_ACTIONS.PROVISION_DEPARTMENT: {
      if (!deps.provisionDepartment) {
        return {
          status: 'error',
          reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
          message: 'provision_department is unavailable in this daemon context',
        };
      }
      try {
        const res = await deps.provisionDepartment(args);
        if (res.ok === false) {
          return {
            status: 'error',
            reason: res.error === 'org_unit_forbidden'
              ? MCP_ERROR_REASONS.SCOPE_FORBIDDEN
              : res.error === 'org_unit_invalid_request' || res.error === 'org_unit_idempotency_conflict'
                ? MCP_ERROR_REASONS.VALIDATION_FAILED
                : MCP_ERROR_REASONS.INTERNAL_ERROR,
            ...res,
          };
        }
        return { status: 'ok', ...res };
      } catch (err) {
        return {
          status: 'error',
          reason: MCP_ERROR_REASONS.INTERNAL_ERROR,
          message: sanitizeMcpErrorMessage(err instanceof Error ? err.message : String(err)),
        };
      }
    }
    case ORG_UNIT_MCP_ACTIONS.UPDATE: {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (!id) return validationError('id is required');
      const body: Record<string, unknown> = {};
      for (const key of ['parentId', 'kind', 'name', 'icon', 'sortOrder', 'headServerId', 'headSessionKey', 'identityContent']) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return orgUnitsHttpRequest('PATCH', `${ORG_UNIT_API_PATH}/${encodeURIComponent(id)}`, body, options);
    }
    case ORG_UNIT_MCP_ACTIONS.DELETE: {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (!id) return validationError('id is required');
      const mode = args.mode === ORG_UNIT_DELETE_MODES.CASCADE
        ? ORG_UNIT_DELETE_MODES.CASCADE
        : ORG_UNIT_DELETE_MODES.REPARENT;
      return orgUnitsHttpRequest(
        'DELETE',
        `${ORG_UNIT_API_PATH}/${encodeURIComponent(id)}?mode=${encodeURIComponent(mode)}`,
        undefined,
        options,
      );
    }
    case ORG_UNIT_MCP_ACTIONS.BIND: {
      if (!args.targetType || !args.targetKey) return validationError('targetType and targetKey are required');
      if (args.unitId === undefined) {
        return validationError('unitId is required (pass explicit null to unbind)');
      }
      if (args.unitId !== null && (typeof args.unitId !== 'string' || !args.unitId.trim())) {
        return validationError('unitId must be a non-empty string or explicit null');
      }
      return orgUnitsHttpRequest(
        'PUT',
        ORG_UNIT_BINDINGS_API_PATH,
        {
          targetType: args.targetType,
          targetKey: args.targetKey,
          unitId: args.unitId,
        },
        options,
      );
    }
    case ORG_UNIT_MCP_ACTIONS.BATCH_INIT: {
      if (!Array.isArray(args.nodes) || args.nodes.length === 0) {
        return validationError('nodes array is required');
      }
      return orgUnitsHttpRequest('POST', ORG_UNIT_BATCH_INIT_API_PATH, { nodes: args.nodes }, options);
    }
    case ORG_UNIT_MCP_ACTIONS.DISPATCH_TASK: {
      return dispatchOrgTask(mergeDispatchArgs(args), options);
    }
    case ORG_UNIT_MCP_ACTIONS.REPORT_DISPATCH: {
      return reportOrgDispatch(mergeDispatchArgs(args), options);
    }
    case ORG_UNIT_MCP_ACTIONS.LIST_DISPATCHES: {
      return listOrgDispatchesFromDaemon(mergeDispatchArgs(args), options);
    }
    default:
      return validationError(`Unsupported action: ${String(action)}`);
  }
}

function mergeDispatchArgs(args: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  if (args.dispatch && typeof args.dispatch === 'object' && !Array.isArray(args.dispatch)) {
    for (const [k, v] of Object.entries(args.dispatch as Record<string, unknown>)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  for (const [k, v] of Object.entries(args)) {
    if (k !== 'dispatch' && v !== undefined) merged[k] = v;
  }
  return merged;
}

export function registerOrgUnitsMcpTool(
  server: McpServer,
  caller: McpRuntimeCaller,
  deps: OrgUnitsMcpToolDeps = {},
): Array<[string, RegisteredTool]> {
  const options: OrgUnitsClientOptions = {
    ...(deps.orgUnitsClientOptions ?? {}),
    callerSessionName: deps.orgUnitsClientOptions?.callerSessionName ?? caller.sessionName ?? undefined,
  };
  const tool = server.registerTool(
    ORG_UNIT_MCP_TOOL,
    {
      description: 'Manage org units & dispatches.',
      inputSchema: orgUnitsManageSchema,
    },
    async (input) => toCallResult(await invokeOrgUnitsManage(input, options, { provisionDepartment: deps.provisionDepartment })),
  );
  return [[ORG_UNIT_MCP_TOOL, tool]];
}
