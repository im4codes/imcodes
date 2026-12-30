import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { getLoadedEnterpriseServerPlugin, getPresenceRouteStore } from '../enterprise-host.js';
import type { EnterpriseMcpCallerContext } from '../enterprise-contract.js';
import { DAEMON_COMMAND_TYPES } from '../../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../../shared/daemon-events.js';
import {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_DEFAULT_TIMEOUT_MS,
  EXTERNAL_MCP_PROTOCOL_VERSION,
  EXTERNAL_MCP_RELAY_DEADLINE_BUFFER_MS,
  EXTERNAL_MCP_TARGET_MACHINE_ARG,
  buildHeterogeneousExternalMcpSchema,
  canonicalJsonStringify,
  mergeTargetMachineIntoInputSchema,
  providerSchemaDeclaresTargetMachineArg,
  resolveExternalMcpAccessClass,
  sortTargetMachines,
  validateExternalMcpCatalogFrame,
  validateExternalMcpInvokeFrame,
  validateExternalMcpResultFrame,
  type ExternalMcpCatalogFrame,
  type ExternalMcpInvokeFrame,
  type ExternalMcpResultPayload,
  type ExternalMcpToolEntry,
} from '../../../shared/external-mcp.js';
import {
  MACHINE_ACTION,
  MACHINE_ACTION_RATE_LIMIT,
  MACHINE_DENIAL_REASON,
  machineActionRequiresExecute,
} from '../../../shared/machine-access-policy.js';
import {
  normalizeRemoteMcpExtensionInvokeResponse,
  type RemoteMcpExtensionCatalogResponse,
  type RemoteMcpGroupDescriptor,
  type RemoteMcpToolDescriptor,
  type RemoteMcpToolTargetMachine,
} from '../../../shared/mcp-extensions.js';
import {
  MACHINE_PRESENCE_STALENESS_MS,
  MACHINE_PRESENCE_STATUS,
  NODE_ROLE,
  resolveMachineListMaxItems,
} from '../../../shared/remote-exec.js';
import {
  AUTHORITY_DENIAL_HEADER,
  SHARED_MACHINE_AUTHORITY_HEADER,
  TURN_AUTHORITY_INVALIDATED_REASON,
} from '../../../shared/shared-machine-authority.js';
import {
  listAccessibleControlledMachines,
  listHostCliControlledMachines,
  resolveMachineTargetServerId,
} from '../share/machine-access.js';
import { resolveHostCliControlPolicy } from '../share/host-cli-control.js';
import { listActorOperableMachineAccess } from '../share/shared-machine-authority.js';
import { describeActionPayload, gateMachineAction, sha256Hex } from '../security/machine-action-gate.js';
import {
  settleMachineExecAuditIntent,
  stageMachineExecAuditIntent,
  type MachineExecAuditHandle,
  type MachineExecAuditResult,
} from '../security/machine-exec-audit.js';
import { resolveEffectivePresenceBatch, resolveEffectivePresenceState } from '../util/presence-route.js';
import { WsBridge, type ExternalMcpDispatchBinding } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import {
  cancelPendingExternalMcp,
  registerPendingExternalMcp,
} from '../ws/external-mcp-registry.js';
import logger from '../util/logger.js';

export type ExternalMcpDispatchOutcome = {
  online: boolean;
  catalogChanged?: boolean;
  result?: ExternalMcpResultPayload;
};

export type ExternalMcpDispatcher = (
  targetServerId: string,
  frame: ExternalMcpInvokeFrame,
  deadlineMs: number,
  binding?: ExternalMcpDispatchBinding,
) => Promise<ExternalMcpDispatchOutcome>;

type ResolvedAuthority = Exclude<Awaited<ReturnType<typeof resolveDaemonCallerAuthority>>, { ok: false }>;

interface NodeCatalogRow {
  id: string;
  node_id: string | null;
  display_name: string | null;
  ref_name: string | null;
  external_mcp_catalog: unknown;
}

interface TargetCatalogServerRow {
  id: string;
  user_id?: string | null;
  node_role: string | null;
  status: string | null;
  last_heartbeat_at: number | null;
  revoked_at: number | null;
  external_mcp_catalog: unknown;
  external_mcp_catalog_owner: string | null;
}

interface FullCatalogRow extends NodeCatalogRow {
  status: string | null;
  last_heartbeat_at: number | null;
}

async function defaultDispatcher(
  db: Database,
  ...[targetServerId, frame, deadlineMs, binding]: Parameters<ExternalMcpDispatcher>
): ReturnType<ExternalMcpDispatcher> {
  const bridge = WsBridge.get(targetServerId);
  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(targetServerId, db);
    return { online: false };
  }
  const generation = bridge.daemonConnectionGeneration();
  if (binding && bridge.getExternalMcpCatalogOwnerToken() !== binding.expectedOwnerToken) {
    return { online: true, catalogChanged: true };
  }
  const pending = registerPendingExternalMcp(targetServerId, frame.correlationId, generation, deadlineMs);
  const sent = bridge.trySendExternalMcpInvoke(JSON.stringify(frame), generation, binding);
  if (sent !== 'sent') {
    cancelPendingExternalMcp(frame.correlationId);
    if (sent === 'catalog_changed') {
      return { online: true, catalogChanged: true };
    }
    if (sent === 'offline') daemonPodRebalancer.requestDaemonRebalance(targetServerId, db);
    return { online: false };
  }
  const result = await pending;
  return { online: true, ...(result ? { result } : {}) };
}

function toEnterpriseCaller(authority: ResolvedAuthority): EnterpriseMcpCallerContext {
  return {
    userId: authority.userId,
    actorUserId: authority.actorUserId,
    isDaemon: authority.isDaemon,
    ...(authority.isDaemon ? { sourceServerId: authority.sourceServerId } : {}),
  };
}

function settleExecAuditResultSafe(
  db: Database,
  targetServerId: string,
  correlationId: string,
  result: MachineExecAuditResult,
  handle?: MachineExecAuditHandle,
): void {
  try {
    const updated = handle !== undefined
      ? settleMachineExecAuditIntent(db, correlationId, result, handle)
      : settleMachineExecAuditIntent(db, correlationId, result);
    if (!updated) {
      logger.warn(
        { serverId: targetServerId, correlationId, outcome: result.outcome },
        'external mcp exec audit row was not updated',
      );
    }
  } catch (err) {
    logger.warn(
      {
        serverId: targetServerId,
        correlationId,
        outcome: result.outcome,
        error: err instanceof Error ? err.message : String(err),
      },
      'external mcp exec audit update failed',
    );
  }
}

function parseCatalogJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function computeCatalogDigest(catalog: ExternalMcpCatalogFrame): string {
  return sha256Hex(canonicalJsonStringify(catalog));
}

function findToolInCatalog(
  rawCatalog: unknown,
  toolName: string,
): { catalog: ExternalMcpCatalogFrame; catalogDigest: string; sourceId: string; tool: ExternalMcpToolEntry } | null {
  const validated = validateExternalMcpCatalogFrame(parseCatalogJson(rawCatalog));
  if (!validated.ok) return null;
  for (const source of validated.value.sources) {
    const found = source.tools.find((entry) => entry.name === toolName);
    if (found) {
      return {
        catalog: validated.value,
        catalogDigest: computeCatalogDigest(validated.value),
        sourceId: source.sourceId,
        tool: found,
      };
    }
  }
  return null;
}

async function loadAccessibleOnlineNodeCatalogs(
  db: Database,
  authority: ResolvedAuthority,
  now: number,
): Promise<Array<{ row: NodeCatalogRow; catalog: ExternalMcpCatalogFrame }>> {
  const maxItems = resolveMachineListMaxItems();
  const presenceStore = getPresenceRouteStore();
  const includeLeaseCandidates = presenceStore !== null;
  const sourceServerId = authority.isDaemon ? authority.sourceServerId : undefined;
  const delegatedActorUserId = authority.kind === 'participant_daemon' ? authority.actorUserId : undefined;
  const hostCliPolicy = authority.kind === 'owner_daemon'
    ? await resolveHostCliControlPolicy(db, {
        sourceServerId: authority.sourceServerId,
        sourceOwnerUserId: authority.userId,
        authorityKind: authority.hasTurnAuthority ? 'owner' : 'absent',
        now,
      })
    : undefined;

  const candidates = delegatedActorUserId
    ? [...(await listActorOperableMachineAccess(db, delegatedActorUserId, now, maxItems, sourceServerId, {
        includeLeaseCandidates,
        statusOnlineOnly: true,
      })).values()]
    : hostCliPolicy?.enabled
      ? await listHostCliControlledMachines(db, hostCliPolicy, maxItems, now, {
          includeLeaseCandidates,
          statusOnlineOnly: true,
        })
      : await listAccessibleControlledMachines(db, authority.userId, now, maxItems, true, {
          ...(sourceServerId ? { excludePrivateOnSourceServerId: sourceServerId } : {}),
          includeLeaseCandidates,
          statusOnlineOnly: true,
        });

  const eligible = candidates.filter((row) => row.revoked_at == null && row.exec_enabled === true);
  const catalogRows: NodeCatalogRow[] = [];

  if (eligible.length > 0) {
    const presence = await resolveEffectivePresenceBatch(
      eligible.map((row) => ({
        serverId: row.id,
        dbNodeId: row.node_id,
        dbStatus: row.status,
        dbLastHeartbeatAt: row.last_heartbeat_at,
      })),
      now,
      MACHINE_PRESENCE_STALENESS_MS,
      presenceStore,
    );
    const onlineIds = eligible
      .filter((row) => presence.get(row.id)?.online === true)
      .map((row) => row.id);
    if (onlineIds.length > 0) {
      const controlledRows = await db.query<NodeCatalogRow>(
        `SELECT id, node_id, display_name, ref_name, external_mcp_catalog
           FROM servers
          WHERE id = ANY($1::text[])
            AND node_role = $2
            AND status = $3
            AND revoked_at IS NULL
            AND external_mcp_catalog IS NOT NULL
            AND external_mcp_catalog_owner IS NOT NULL`,
        [onlineIds, NODE_ROLE.CONTROLLED, MACHINE_PRESENCE_STATUS.ONLINE],
      );
      catalogRows.push(...controlledRows);
    }
  }

  // Owner-authorized FULL daemons (including the calling daemon itself) may also advertise
  // local External MCP v1 catalogs. Shared-session participants MUST NEVER see owner FULL daemons.
  if (authority.kind !== 'participant_daemon') {
    const fullCandidates = await db.query<FullCatalogRow>(
      `SELECT id, node_id, display_name, ref_name, status, last_heartbeat_at, external_mcp_catalog
         FROM servers
        WHERE user_id = $1
          AND node_role = $2
          AND status = $3
          AND revoked_at IS NULL
          AND external_mcp_catalog IS NOT NULL
          AND external_mcp_catalog_owner IS NOT NULL`,
      [authority.userId, NODE_ROLE.FULL, MACHINE_PRESENCE_STATUS.ONLINE],
    );
    const seenIds = new Set(catalogRows.map((row) => row.id));
    const uniqueFull = fullCandidates.filter((row) => !seenIds.has(row.id));
    if (uniqueFull.length > 0) {
      const fullPresence = await resolveEffectivePresenceBatch(
        uniqueFull.map((row) => ({
          serverId: row.id,
          dbNodeId: row.node_id,
          dbStatus: row.status,
          dbLastHeartbeatAt: row.last_heartbeat_at,
        })),
        now,
        MACHINE_PRESENCE_STALENESS_MS,
        presenceStore,
      );
      for (const row of uniqueFull) {
        if (fullPresence.get(row.id)?.online === true) {
          catalogRows.push(row);
        }
      }
    }
  }

  if (catalogRows.length === 0) return [];

  const results: Array<{ row: NodeCatalogRow; catalog: ExternalMcpCatalogFrame }> = [];
  for (const row of catalogRows) {
    const validated = validateExternalMcpCatalogFrame(parseCatalogJson(row.external_mcp_catalog));
    if (!validated.ok) {
      logger.warn({ serverId: row.id, error: validated.error }, 'Skipped invalid persisted external_mcp_catalog');
      continue;
    }
    if (validated.value.sources.length === 0) continue;
    results.push({ row, catalog: validated.value });
  }
  return results;
}

function mergeControlledNodeCatalogs(
  pluginCatalog: RemoteMcpExtensionCatalogResponse,
  nodeCatalogs: Awaited<ReturnType<typeof loadAccessibleOnlineNodeCatalogs>>,
): RemoteMcpExtensionCatalogResponse {
  const pluginGroups = Array.isArray(pluginCatalog.groups) ? pluginCatalog.groups : [];
  const pluginTools = Array.isArray(pluginCatalog.tools) ? pluginCatalog.tools : [];
  const pluginToolNames = new Set(pluginTools.map((tool) => tool.name));
  const groupsById = new Map<string, RemoteMcpGroupDescriptor>();
  for (const group of pluginGroups) {
    groupsById.set(group.id, group);
  }

  const mergedByName = new Map<string, {
    targets: Array<{
      target: RemoteMcpToolTargetMachine;
      tool: ExternalMcpToolEntry;
      group: RemoteMcpGroupDescriptor;
      baseSchema: Record<string, unknown>;
      schemaKey: string;
    }>;
    seenServerIds: Set<string>;
  }>();

  for (const { row, catalog } of nodeCatalogs) {
    const nodeName = row.display_name?.trim() || row.ref_name?.trim() || undefined;
    for (const source of catalog.sources) {
      const group: RemoteMcpGroupDescriptor = {
        id: source.group.id,
        summary: source.group.summary,
        ...(source.group.aliases ? { aliases: source.group.aliases } : {}),
      };
      if (!groupsById.has(group.id)) {
        groupsById.set(group.id, group);
      }
      for (const tool of source.tools) {
        if (pluginToolNames.has(tool.name)) continue;
        const target: RemoteMcpToolTargetMachine = {
          serverId: row.id,
          ...(row.node_id ? { nodeId: row.node_id } : {}),
          ...(nodeName ? { name: nodeName } : {}),
          sourceId: source.sourceId,
        };
        const schemaKey = canonicalJsonStringify(tool.inputSchema);
        const existing = mergedByName.get(tool.name);
        if (existing) {
          if (!existing.seenServerIds.has(row.id)) {
            existing.seenServerIds.add(row.id);
            existing.targets.push({ target, tool, group, baseSchema: tool.inputSchema, schemaKey });
          }
          continue;
        }
        mergedByName.set(tool.name, {
          targets: [{ target, tool, group, baseSchema: tool.inputSchema, schemaKey }],
          seenServerIds: new Set([row.id]),
        });
      }
    }
  }

  const nodeTools: RemoteMcpToolDescriptor[] = [...mergedByName.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, entry]) => {
      const sortedEntries = [...entry.targets].sort((left, right) => {
        const order = sortTargetMachines([left.target, right.target]);
        return order[0] === left.target ? -1 : 1;
      });
      const canonical = sortedEntries[0]!;
      const distinctSchemas = new Set(sortedEntries.map((item) => item.schemaKey));
      if (distinctSchemas.size <= 1) {
        const sortedTargets = sortedEntries.map((item) => item.target);
        return {
          name: canonical.tool.name,
          groupId: canonical.group.id,
          groupSummary: canonical.group.summary,
          ...(canonical.group.aliases ? { groupAliases: canonical.group.aliases } : {}),
          description: canonical.tool.description,
          inputSchema: mergeTargetMachineIntoInputSchema(canonical.baseSchema, sortedTargets),
          targetMachines: sortedTargets,
        };
      }
      // Heterogeneous parameter schemas across nodes: preserve every target's exact schema
      // and publish a deterministic oneOf union discriminated by `machine`.
      const targetMachinesWithSchemas: RemoteMcpToolTargetMachine[] = sortedEntries.map((item) => ({
        ...item.target,
        inputSchema: mergeTargetMachineIntoInputSchema(item.baseSchema, [item.target]),
      }));
      return {
        name: canonical.tool.name,
        groupId: canonical.group.id,
        groupSummary: canonical.group.summary,
        ...(canonical.group.aliases ? { groupAliases: canonical.group.aliases } : {}),
        description: canonical.tool.description,
        inputSchema: buildHeterogeneousExternalMcpSchema(targetMachinesWithSchemas),
        targetMachines: targetMachinesWithSchemas,
      };
    });

  return {
    groups: [...groupsById.values()],
    tools: [...pluginTools, ...nodeTools],
  };
}

export function createMcpExtensionsRoutes(dispatcher?: ExternalMcpDispatcher) {
  const routes = new Hono<{
    Bindings: Env;
    Variables: { userId: string; role: string; nodeRole?: string; authServerId?: string };
  }>();

  routes.use('/mcp/extensions', requireAuth());
  routes.use('/mcp/extensions/*', requireAuth());

  routes.get('/mcp/extensions', async (c) => {
    const authority = await resolveDaemonCallerAuthority(c);
    if (!authority.ok) return daemonScopeFailure(c, authority);
    const plugin = getLoadedEnterpriseServerPlugin();
    const pluginCatalog = plugin?.listRemoteMcpExtensions
      ? await plugin.listRemoteMcpExtensions(c.env.DB, toEnterpriseCaller(authority))
      : { groups: [], tools: [] };
    const nodeCatalogs = await loadAccessibleOnlineNodeCatalogs(c.env.DB, authority, Date.now());
    if (nodeCatalogs.length === 0) {
      return c.json<RemoteMcpExtensionCatalogResponse>({
        groups: Array.isArray(pluginCatalog?.groups) ? pluginCatalog.groups : [],
        tools: Array.isArray(pluginCatalog?.tools) ? pluginCatalog.tools : [],
      });
    }
    return c.json<RemoteMcpExtensionCatalogResponse>(
      mergeControlledNodeCatalogs(pluginCatalog, nodeCatalogs),
    );
  });

  routes.post('/mcp/extensions/invoke', async (c) => {
    const authority = await resolveDaemonCallerAuthority(c);
    if (!authority.ok) return daemonScopeFailure(c, authority);

    let body: { toolName?: unknown; arguments?: unknown; targetServerId?: unknown };
    try {
      body = (await c.req.json()) as { toolName?: unknown; arguments?: unknown; targetServerId?: unknown };
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    const toolName = typeof body?.toolName === 'string' ? body.toolName.trim() : '';
    const args = body?.arguments === undefined ? {} : body.arguments;
    if (!toolName || typeof args !== 'object' || args === null || Array.isArray(args)) {
      return c.json({ error: 'invalid_extension_invoke_request' }, 400);
    }

    const queryTargetRef = c.req.query('serverId')?.trim() || undefined;
    let bodyTargetRef: string | undefined;
    if (body?.targetServerId !== undefined) {
      if (typeof body.targetServerId !== 'string' || !body.targetServerId.trim()) {
        return c.json({ error: 'invalid_extension_invoke_request' }, 400);
      }
      bodyTargetRef = body.targetServerId.trim();
    }

    const plugin = getLoadedEnterpriseServerPlugin();
    if (!queryTargetRef && !bodyTargetRef && plugin?.invokeRemoteMcpExtension) {
      let shouldInvokePlugin = true;
      if (plugin.listRemoteMcpExtensions) {
        const pluginCatalog = await plugin.listRemoteMcpExtensions(c.env.DB, toEnterpriseCaller(authority));
        shouldInvokePlugin = Array.isArray(pluginCatalog?.tools)
          && pluginCatalog.tools.some((tool) => tool.name === toolName);
      }
      if (shouldInvokePlugin) {
        const result = await plugin.invokeRemoteMcpExtension(
          c.env.DB,
          toEnterpriseCaller(authority),
          { toolName, arguments: args as Record<string, unknown> },
        );
        const normalized = normalizeRemoteMcpExtensionInvokeResponse(result);
        if (!normalized.ok) {
          return c.json({ error: normalized.error }, normalized.status);
        }
        return c.json(normalized.value);
      }
    }

    if (!queryTargetRef && !bodyTargetRef && !authority.isDaemon) {
      return c.json({ error: 'extension_tool_not_found' }, 404);
    }

    const isFullDaemonCaller = authority.isDaemon && c.get('nodeRole') === NODE_ROLE.FULL;
    const isInteractiveOwner = authority.kind === 'interactive_user';
    if (!isFullDaemonCaller && !isInteractiveOwner) {
      return c.json({ error: 'scoped_auth' }, 403);
    }
    const sourceServerId = authority.isDaemon ? authority.sourceServerId : null;
    const now = Date.now();

    let targetId: string | null = null;
    if (queryTargetRef && bodyTargetRef) {
      const resolvedQuery = await resolveMachineTargetServerId(c.env.DB, queryTargetRef);
      const resolvedBody = await resolveMachineTargetServerId(c.env.DB, bodyTargetRef);
      if (!resolvedQuery || !resolvedBody) {
        return c.json({ error: 'target_forbidden' }, 403);
      }
      if (resolvedQuery !== resolvedBody) {
        return c.json({ error: 'conflicting_target_server_id' }, 400);
      }
      targetId = resolvedQuery;
    } else if (queryTargetRef || bodyTargetRef) {
      targetId = await resolveMachineTargetServerId(c.env.DB, (queryTargetRef ?? bodyTargetRef)!);
      if (!targetId) {
        return c.json({ error: 'target_forbidden' }, 403);
      }
    } else {
      if (!isFullDaemonCaller && !isInteractiveOwner) {
        return c.json({ error: 'extension_tool_not_found' }, 404);
      }
      const nodeCatalogs = await loadAccessibleOnlineNodeCatalogs(c.env.DB, authority, now);
      const matches = nodeCatalogs
        .filter(({ catalog }) => catalog.sources.some((src) => src.tools.some((tool) => tool.name === toolName)))
        .map(({ row }) => ({
          serverId: row.id,
          ...(row.node_id ? { nodeId: row.node_id } : {}),
        }));
      if (matches.length === 0) {
        return c.json({ error: 'extension_tool_not_found' }, 404);
      }
      if (matches.length > 1) {
        return c.json({
          error: 'ambiguous_extension_tool_target',
          targetMachines: matches,
        }, 400);
      }
      targetId = matches[0]!.serverId;
    }

    // Read target metadata AND presence internally BEFORE admission, keeping ZERO async gaps
    // between `gateMachineAction` returning `{ ok: true }` and dispatch, and NEVER revealing
    // 404/503 until admission succeeds.
    const targetRow = await c.env.DB.queryOne<TargetCatalogServerRow>(
      `SELECT id, user_id, node_role, status, last_heartbeat_at, revoked_at, external_mcp_catalog, external_mcp_catalog_owner
         FROM servers
        WHERE id = $1`,
      [targetId],
    );
    const presence = targetRow
      ? await resolveEffectivePresenceState({
          serverId: targetRow.id,
          dbStatus: targetRow.status,
          dbLastHeartbeatAt: targetRow.last_heartbeat_at,
          now,
          maxStalenessMs: MACHINE_PRESENCE_STALENESS_MS,
          presenceStore: getPresenceRouteStore(),
        })
      : { online: false, lastHeartbeatAt: null, lease: null, storeError: false };

    let declared: ReturnType<typeof findToolInCatalog> = null;
    let action: (typeof MACHINE_ACTION)[keyof typeof MACHINE_ACTION] = MACHINE_ACTION.EXEC;
    let expectedAccessClass: (typeof EXTERNAL_MCP_ACCESS_CLASS)[keyof typeof EXTERNAL_MCP_ACCESS_CLASS] = EXTERNAL_MCP_ACCESS_CLASS.EXECUTE;
    let cleanArgs: Record<string, unknown> = { ...(args as Record<string, unknown>) };
    let payloadSummary = describeActionPayload(JSON.stringify({ tool: toolName, sourceId: null, arguments: cleanArgs }));
    let auditSourceServerId = sourceServerId ?? targetId;
    let delegatedActorUserId: string | undefined;
    let accessSource: string | null = 'owner';

    if (targetRow?.node_role === NODE_ROLE.FULL) {
      // Strict owner-only isolation for FULL daemons: cross-tenant and shared-session
      // participant callers MUST fail closed with 403.
      if (
        authority.kind === 'participant_daemon'
        || !targetRow.user_id
        || targetRow.user_id !== authority.userId
      ) {
        return c.json({ error: 'target_forbidden' }, 403);
      }
      if (targetRow.revoked_at != null) {
        return c.json({ error: 'extension_tool_not_found' }, 404);
      }
      declared = findToolInCatalog(targetRow.external_mcp_catalog, toolName);
      if (declared && !providerSchemaDeclaresTargetMachineArg(declared.tool.inputSchema)) {
        delete cleanArgs[EXTERNAL_MCP_TARGET_MACHINE_ARG];
      }
      expectedAccessClass = declared
        ? resolveExternalMcpAccessClass(declared.tool.accessClass)
        : EXTERNAL_MCP_ACCESS_CLASS.EXECUTE;
      action = expectedAccessClass === EXTERNAL_MCP_ACCESS_CLASS.VIEW
        ? MACHINE_ACTION.VIEW
        : MACHINE_ACTION.EXEC;
      payloadSummary = describeActionPayload(
        JSON.stringify({ tool: toolName, sourceId: declared?.sourceId ?? null, arguments: cleanArgs }),
      );
      if (!declared) {
        return c.json({ error: 'extension_tool_not_found' }, 404);
      }
    } else {
      if (!isFullDaemonCaller || !sourceServerId || targetId === sourceServerId) {
        return c.json({ error: 'scoped_auth' }, 403);
      }
      declared = (
        targetRow
        && targetRow.revoked_at == null
        && targetRow.node_role === NODE_ROLE.CONTROLLED
      )
        ? findToolInCatalog(targetRow.external_mcp_catalog, toolName)
        : null;
      if (declared && !providerSchemaDeclaresTargetMachineArg(declared.tool.inputSchema)) {
        delete cleanArgs[EXTERNAL_MCP_TARGET_MACHINE_ARG];
      }
      expectedAccessClass = declared
        ? resolveExternalMcpAccessClass(declared.tool.accessClass)
        : EXTERNAL_MCP_ACCESS_CLASS.EXECUTE;
      action = expectedAccessClass === EXTERNAL_MCP_ACCESS_CLASS.VIEW
        ? MACHINE_ACTION.VIEW
        : MACHINE_ACTION.EXEC;
      payloadSummary = describeActionPayload(
        JSON.stringify({ tool: toolName, sourceId: declared?.sourceId ?? null, arguments: cleanArgs }),
      );
      const gate = await gateMachineAction(c.env.DB, {
        token: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
        signingKey: c.env.JWT_SIGNING_KEY,
        authenticatedSourceServerId: sourceServerId,
        sourceOwnerUserId: authority.userId,
        targetServerId: targetId,
        action,
        now,
        payload: payloadSummary,
      });
      if (!gate.ok) {
        if (gate.status === 429) c.header('Retry-After', String(MACHINE_ACTION_RATE_LIMIT.WINDOW_MS / 1000));
        if (gate.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED) {
          c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
        }
        return c.json({ error: gate.wireReason }, gate.status);
      }
      if (!targetRow || targetRow.revoked_at != null || targetRow.node_role !== NODE_ROLE.CONTROLLED || !declared) {
        return c.json({ error: 'extension_tool_not_found' }, 404);
      }
      auditSourceServerId = sourceServerId;
      delegatedActorUserId = gate.admission.delegatedActorUserId;
      accessSource = gate.admission.target.access_source;
    }

    const ownerToken = typeof targetRow.external_mcp_catalog_owner === 'string'
      && targetRow.external_mcp_catalog_owner.trim()
      ? targetRow.external_mcp_catalog_owner
      : null;
    if (!presence.online || !ownerToken) {
      return c.json({ error: 'target_unavailable' }, 503);
    }

    const correlationId = randomBytes(16).toString('hex');
    const validatedFrame = validateExternalMcpInvokeFrame({
      type: DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      correlationId,
      sourceId: declared.sourceId,
      toolName,
      arguments: cleanArgs,
      timeoutMs: EXTERNAL_MCP_DEFAULT_TIMEOUT_MS,
    });
    if (!validatedFrame.ok) {
      const status = validatedFrame.error === 'external_mcp_arguments_too_large' ? 413 : 400;
      return c.json({ error: validatedFrame.error }, status);
    }

    const requiresExecuteAudit = machineActionRequiresExecute(action);
    const auditHandle = requiresExecuteAudit
      ? stageMachineExecAuditIntent(c.env.DB, {
          correlationId,
          userId: authority.userId,
          sourceServerId: auditSourceServerId,
          targetServerId: targetId,
          ...payloadSummary,
          shell: action,
          now,
          action,
          ...(delegatedActorUserId ? { delegatedActorUserId } : {}),
          accessSource,
        })
      : undefined;

    const dispatchBinding: ExternalMcpDispatchBinding = {
      expectedOwnerToken: ownerToken,
      expectedCatalogDigest: declared.catalogDigest,
      sourceId: declared.sourceId,
      toolName,
      expectedAccessClass,
    };

    const deadlineMs = validatedFrame.value.timeoutMs + EXTERNAL_MCP_RELAY_DEADLINE_BUFFER_MS;
    let dispatch: ExternalMcpDispatchOutcome;
    try {
      const dispatchToTarget = dispatcher ?? defaultDispatcher.bind(null, c.env.DB);
      dispatch = await dispatchToTarget(targetId, validatedFrame.value, deadlineMs, dispatchBinding);
    } catch {
      if (requiresExecuteAudit) {
        settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
          outcome: 'dispatched_no_result',
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          now: Date.now(),
        }, auditHandle);
      }
      return c.json({ error: 'extension_invoke_failed' }, 502);
    }

    if (dispatch.catalogChanged) {
      if (requiresExecuteAudit) {
        settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
          outcome: 'not_dispatched',
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          now: Date.now(),
        }, auditHandle);
      }
      return c.json({ error: 'extension_catalog_changed' }, 409);
    }

    if (!dispatch.online) {
      if (requiresExecuteAudit) {
        settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
          outcome: 'not_dispatched',
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          now: Date.now(),
        }, auditHandle);
      }
      return c.json({ error: 'target_unavailable' }, 503);
    }

    if (!dispatch.result) {
      if (requiresExecuteAudit) {
        settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
          outcome: 'dispatched_no_result',
          exitCode: null,
          timedOut: true,
          durationMs: 0,
          now: Date.now(),
        }, auditHandle);
      }
      return c.json({ error: 'extension_invoke_timeout' }, 504);
    }

    const validatedResult = validateExternalMcpResultFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
      ...dispatch.result,
    });
    if (!validatedResult.ok) {
      if (requiresExecuteAudit) {
        settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
          outcome: 'dispatched_no_result',
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          now: Date.now(),
        }, auditHandle);
      }
      return c.json({ error: validatedResult.error }, 502);
    }

    if (!validatedResult.value.ok) {
      if (requiresExecuteAudit) {
        settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
          outcome: 'spawn_error',
          exitCode: null,
          timedOut: false,
          durationMs: validatedResult.value.durationMs ?? 0,
          now: Date.now(),
        }, auditHandle);
      }
      return c.json({
        isError: true,
        structuredContent: { status: 'error', error: validatedResult.value.error },
        content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: validatedResult.value.error }) }],
      });
    }

    if (requiresExecuteAudit) {
      settleExecAuditResultSafe(c.env.DB, targetId, correlationId, {
        outcome: 'completed',
        exitCode: null,
        timedOut: false,
        durationMs: validatedResult.value.durationMs ?? 0,
        now: Date.now(),
      }, auditHandle);
    }
    return c.json(validatedResult.value.result);
  });

  return routes;
}

export const mcpExtensionsRoutes = createMcpExtensionsRoutes();
