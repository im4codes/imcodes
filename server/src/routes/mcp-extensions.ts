import { Hono } from 'hono';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { daemonScopeFailure, resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import type { EnterpriseMcpCallerContext } from '../enterprise-contract.js';
import {
  normalizeRemoteMcpExtensionInvokeResponse,
  type RemoteMcpExtensionCatalogResponse,
} from '../../../shared/mcp-extensions.js';

export const mcpExtensionsRoutes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

mcpExtensionsRoutes.use('/mcp/extensions', requireAuth());
mcpExtensionsRoutes.use('/mcp/extensions/*', requireAuth());

function toEnterpriseCaller(
  authority: Exclude<Awaited<ReturnType<typeof resolveDaemonCallerAuthority>>, { ok: false }>,
): EnterpriseMcpCallerContext {
  return {
    userId: authority.userId,
    actorUserId: authority.actorUserId,
    isDaemon: authority.isDaemon,
    ...(authority.isDaemon ? { sourceServerId: authority.sourceServerId } : {}),
  };
}

mcpExtensionsRoutes.get('/mcp/extensions', async (c) => {
  const authority = await resolveDaemonCallerAuthority(c);
  if (!authority.ok) return daemonScopeFailure(c, authority);
  const plugin = getLoadedEnterpriseServerPlugin();
  if (!plugin?.listRemoteMcpExtensions) {
    return c.json<RemoteMcpExtensionCatalogResponse>({ groups: [], tools: [] });
  }
  const catalog = await plugin.listRemoteMcpExtensions(c.env.DB, toEnterpriseCaller(authority));
  return c.json<RemoteMcpExtensionCatalogResponse>({
    groups: Array.isArray(catalog?.groups) ? catalog.groups : [],
    tools: Array.isArray(catalog?.tools) ? catalog.tools : [],
  });
});

mcpExtensionsRoutes.post('/mcp/extensions/invoke', async (c) => {
  const authority = await resolveDaemonCallerAuthority(c);
  if (!authority.ok) return daemonScopeFailure(c, authority);

  let body: { toolName?: unknown; arguments?: unknown };
  try {
    body = (await c.req.json()) as { toolName?: unknown; arguments?: unknown };
  } catch {
    return c.json({ error: 'invalid_json' }, 400);
  }

  const toolName = typeof body?.toolName === 'string' ? body.toolName.trim() : '';
  const args = body?.arguments === undefined ? {} : body.arguments;
  if (!toolName || typeof args !== 'object' || args === null || Array.isArray(args)) {
    return c.json({ error: 'invalid_extension_invoke_request' }, 400);
  }

  const plugin = getLoadedEnterpriseServerPlugin();
  if (!plugin?.invokeRemoteMcpExtension) {
    return c.json({ error: 'extension_tool_not_found' }, 404);
  }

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
});
