import { TASK_PAIR_TITLE_AUTHORITY_PATH } from './task-pair-title-access.js';
import { NODE_ROLE, type NodeRole } from './remote-exec.js';
import { ALIAS_API_PATH } from './alias-types.js';
import { VERIFICATION_MACHINE_API_PATH } from './verification-machine.js';
import { MESSAGE_PINS_API_PATH } from './message-pins.js';
import { DELIVERABLES_API_PATH } from './deliverables.js';
import { RECENT_TOPICS_API_PATH } from './recent-topics.js';
import { WORK_REPORTS_API_PATH } from './work-reports.js';
import { WORK_PLANS_API_PATH } from './work-plans.js';
import { CAPABILITY_HTTP_PATH } from './capability-management.js';
import {
  CLOUD_DOCS_API_PATH,
  CLOUD_DOCS_AUTO_SUMMARY_FAIL_SUBPATH,
  CLOUD_DOCS_AUTO_SUMMARY_HEARTBEAT_PATH,
  CLOUD_DOCS_AUTO_SUMMARY_START_SUBPATH,
  CLOUD_DOCS_AUTO_SUMMARY_SUBPATH,
  CLOUD_DOCS_CONVERT_SUBPATH,
  CLOUD_DOCS_DOC_STATE_SUBPATH,
  CLOUD_DOCS_DOCBUILDER_SUBPATH,
  CLOUD_DOCS_FILE_SUBPATH,
  CLOUD_DOCS_IDENTITY_AUTH_SUBPATH,
  CLOUD_DOCS_INSPECT_SUBPATH,
  CLOUD_DOCS_OPS_SUBPATH,
  RECENT_DOCUMENTS_API_PATH,
} from './cloud-docs.js';
import {
  CLOUD_DOC_INDEX_STATUS_API_PATH,
  CLOUD_DOC_REINDEX_SUBPATH,
  CLOUD_DOC_SEARCH_API_PATH,
  CLOUD_DOC_WIKI_INDEX_SUBPATH,
} from './cloud-doc-search.js';
import { WORKER_SESSION_SNAPSHOT_ROUTE_SEGMENT } from './worker-session-snapshot.js';
import { CONTROLLED_NODE_ARTIFACT_UPGRADE_PATH } from './controlled-node-artifacts.js';
import { COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH } from './computer-use.js';
import { USAGE_INGEST_ROUTE_SUFFIX } from './usage-analytics.js';
import { PORT_FORWARD_API_PATH } from './port-forward.js';
import {
  LOCAL_PREVIEW_BOOKMARKS_API_PATH,
  LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH,
} from './local-preview-bookmarks.js';
import { MINI_APPS_API_PATH, MINI_APPS_DEPLOY_SUBPATH } from './mini-apps.js';
import { VOICE_HOTWORDS_API_PATH } from './voice-hotwords.js';
import { CRON_MANAGED_ROUTE_SEGMENT, CRON_RESTRICTED_MANAGED_ROUTE_SEGMENT } from './cron-types.js';
import { CRON_RESTRICTED_ROUTE_SEGMENT } from './shared-machine-authority.js';
import { CLI_CONTROL_DAEMON_SUBPATH } from './cli-control.js';
import { MCP_EXTENSIONS_API_PATH, MCP_EXTENSIONS_INVOKE_API_PATH } from './mcp-extensions.js';
import { COLLAB_API_PATH } from './cross-server-collab.js';
import { QUICK_COLLAB_API_PATH } from './quick-collab-agents.js';
import { QUICK_COLLAB_VOTE_API_PATH } from './quick-collab-votes.js';
import { R2_RELAY_API } from './r2-relay.js';
import { SESSION_CONTROL_COLLAB_PATHS } from './session-mcp-control.js';
import { CHANNEL_DAEMON_BOTS_SUBPATH } from './channel-plugins.js';
import { MOBILE_ASSISTANT_API_PATH, MOBILE_ASSISTANT_API_PREFIX } from './mobile-assistant.js';
import {
  MOBILE_ASSISTANT_ACTION_API_PATH,
  MOBILE_ASSISTANT_ACTION_SUBPATH,
} from './mobile-assistant-actions.js';
import { MOBILE_ASSISTANT_SMS_API_PATH, MOBILE_ASSISTANT_SMS_SUBPATH } from './mobile-assistant-sms.js';
import {
  ORG_UNIT_API_PATH,
  ORG_UNIT_BATCH_INIT_API_PATH,
  ORG_UNIT_BINDINGS_API_PATH,
} from './org-units.js';
import { ORG_DISPATCH_API_PATH } from './org-dispatches.js';
import { IMPORTANT_MEMORY_API_PATH } from './important-memory.js';
import { IMPORTANT_MEMORY_COMPACTION_SUBPATHS } from './important-memory-compaction.js';
import { KNOWLEDGE_MOUNT_API_PATH } from './knowledge-mounts.js';

export const DAEMON_TOKEN_ROUTE_NOT_ALLOWED = 'daemon_token_route_not_allowed';
export type DaemonHttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export interface DaemonTokenRoute {
  method: DaemonHttpMethod;
  path: string;
  roles: readonly NodeRole[];
}

const full = (method: DaemonHttpMethod, path: string): DaemonTokenRoute => ({ method, path, roles: [NODE_ROLE.FULL] });
const server = '/api/server/:serverId';

/**
 * Daemon credentials are NOT account credentials. This is the complete REST
 * admission surface, not a prefix grant. Adding a route here does not bypass
 * its ownership, scope, revocation or controlled-node checks.
 *
 * Sources: daemon/context/capability HTTP clients and released daemon history.
 * Binding uses an account API key; enrollment bootstrap/download uses a ticket;
 * WS authenticates its own handshake. None of those is a REST account grant.
 */
export const DAEMON_TOKEN_ROUTES: readonly DaemonTokenRoute[] = [
  full('GET', TASK_PAIR_TITLE_AUTHORITY_PATH),
  full('GET', VERIFICATION_MACHINE_API_PATH),
  full('PUT', VERIFICATION_MACHINE_API_PATH),
  full('DELETE', `${VERIFICATION_MACHINE_API_PATH}/:id`),
  full('POST', `${VERIFICATION_MACHINE_API_PATH}/:id/verification`),
  full('GET', ALIAS_API_PATH),
  full('POST', ALIAS_API_PATH),
  full('DELETE', `${ALIAS_API_PATH}/:name`),
  full('GET', VOICE_HOTWORDS_API_PATH),
  full('PUT', VOICE_HOTWORDS_API_PATH),
  full('GET', MOBILE_ASSISTANT_API_PATH.DEVICES),
  full('POST', MOBILE_ASSISTANT_API_PATH.INVOKE),
  full('GET', MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES),
  full('GET', `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_SMS_SUBPATH.ATTACHMENT_BY_ID}`),
  full('GET', MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS),
  full('POST', MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER),
  full('GET', MOBILE_ASSISTANT_ACTION_API_PATH.LIST),
  full('GET', `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_ACTION_SUBPATH.BY_ID}`),
  full('POST', `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_ACTION_SUBPATH.CANCEL}`),
  full('GET', ORG_UNIT_API_PATH),
  full('POST', ORG_UNIT_API_PATH),
  full('PATCH', `${ORG_UNIT_API_PATH}/:id`),
  full('DELETE', `${ORG_UNIT_API_PATH}/:id`),
  full('PUT', ORG_UNIT_BINDINGS_API_PATH),
  full('POST', ORG_UNIT_BATCH_INIT_API_PATH),
  full('GET', ORG_DISPATCH_API_PATH),
  full('POST', ORG_DISPATCH_API_PATH),
  full('POST', `${ORG_DISPATCH_API_PATH}/:dispatchId/delivered`),
  full('PATCH', `${ORG_DISPATCH_API_PATH}/:dispatchId`),
  full('GET', IMPORTANT_MEMORY_API_PATH),
  full('POST', IMPORTANT_MEMORY_API_PATH),
  full('PATCH', `${IMPORTANT_MEMORY_API_PATH}/:id`),
  full('DELETE', `${IMPORTANT_MEMORY_API_PATH}/:id`),
  full('POST', `${IMPORTANT_MEMORY_API_PATH}/:id/restore`),
  full('POST', `${IMPORTANT_MEMORY_API_PATH}/import-legacy`),
  full('POST', `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.ACQUIRE_LEASE}`),
  full('POST', `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RELEASE_LEASE}`),
  full('POST', `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.COMMIT}`),
  full('POST', `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RUN}`),
  full('GET', `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RUNS}`),
  full('GET', `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RUN_DETAIL_PREFIX}:runId`),
  full('POST', `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RUNS_PREFIX}:runId${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.REVERT_SUFFIX}`),
  full('GET', `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.CONFLICTS}`),
  full('POST', `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.CONFLICTS_PREFIX}:groupId${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.RESOLVE_SUFFIX}`),
  full('POST', `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.LEGACY_PREVIEW}`),
  full('POST', `${IMPORTANT_MEMORY_API_PATH}${IMPORTANT_MEMORY_COMPACTION_SUBPATHS.LEGACY_APPLY}`),
  full('GET', KNOWLEDGE_MOUNT_API_PATH),
  full('GET', `${KNOWLEDGE_MOUNT_API_PATH}/resolve-l0`),
  full('POST', KNOWLEDGE_MOUNT_API_PATH),
  full('DELETE', `${KNOWLEDGE_MOUNT_API_PATH}/:id`),
  full('PUT', `${KNOWLEDGE_MOUNT_API_PATH}/prefs`),
  full('POST', `${KNOWLEDGE_MOUNT_API_PATH}/move`),
  full('POST', `${KNOWLEDGE_MOUNT_API_PATH}/migrate-legacy-pin`),
  full('GET', `${KNOWLEDGE_MOUNT_API_PATH}/folder-outline/:folderId`),
  full('POST', `${KNOWLEDGE_MOUNT_API_PATH}/search`),
  full('GET', MESSAGE_PINS_API_PATH),
  full('GET', `${MESSAGE_PINS_API_PATH}/:id`),
  full('POST', MESSAGE_PINS_API_PATH),
  full('DELETE', `${MESSAGE_PINS_API_PATH}/:id`),
  full('GET', DELIVERABLES_API_PATH),
  full('GET', `${DELIVERABLES_API_PATH}/:id`),
  full('POST', DELIVERABLES_API_PATH),
  full('PATCH', `${DELIVERABLES_API_PATH}/:id`),
  full('DELETE', `${DELIVERABLES_API_PATH}/:id`),
  full('GET', RECENT_TOPICS_API_PATH),
  full('POST', RECENT_TOPICS_API_PATH),
  full('PATCH', `${RECENT_TOPICS_API_PATH}/:id`),
  full('DELETE', `${RECENT_TOPICS_API_PATH}/:id`),
  full('GET', WORK_REPORTS_API_PATH),
  full('GET', `${WORK_REPORTS_API_PATH}/:id`),
  full('POST', WORK_REPORTS_API_PATH),
  full('PATCH', `${WORK_REPORTS_API_PATH}/:id`),
  full('DELETE', `${WORK_REPORTS_API_PATH}/:id`),
  full('GET', WORK_PLANS_API_PATH),
  full('GET', `${WORK_PLANS_API_PATH}/:id`),
  full('POST', WORK_PLANS_API_PATH),
  full('PATCH', `${WORK_PLANS_API_PATH}/:id`),
  full('DELETE', `${WORK_PLANS_API_PATH}/:id`),
  full('GET', CAPABILITY_HTTP_PATH.LIST),
  full('POST', CAPABILITY_HTTP_PATH.INSTALL),
  full('GET', `${CAPABILITY_HTTP_PATH.MANAGE_PREFIX}/:capabilityId`),
  full('GET', `${CAPABILITY_HTTP_PATH.OPERATION_PREFIX}/:operationId`),
  full('POST', `${CAPABILITY_HTTP_PATH.OPERATION_PREFIX}/:operationId/cancel`),
  full('POST', `${CAPABILITY_HTTP_PATH.MANAGE_PREFIX}/:capabilityId/manage`),
  full('PUT', `${CAPABILITY_HTTP_PATH.BLOB_PREFIX}/:versionId`),
  full('GET', `${CAPABILITY_HTTP_PATH.BLOB_PREFIX}/:versionId`),
  full('POST', `${CAPABILITY_HTTP_PATH.BLOB_PREFIX}/:versionId/access`),
  full('GET', '/api/memory/projection-owner'),
  full('GET', '/api/memory/sources'),
  full('POST', '/api/shared-context/memory/search'),
  full('POST', '/api/shared-context/:serverId/shared-context/memory/recall'),
  full('GET', '/api/shared-context/personal-memory'),
  full('POST', '/api/embedding'),
  full('GET', '/api/machines'),
  full('POST', '/api/machines/:serverId/display-name'),
  full('POST', '/api/machines/:serverId/remark'),
  full('POST', '/api/machines/desk-binding'),
  full('GET', '/api/team'),
  full('GET', CONTROLLED_NODE_ARTIFACT_UPGRADE_PATH),
  full('HEAD', CONTROLLED_NODE_ARTIFACT_UPGRADE_PATH),
  full('POST', '/api/machine/exec'),
  full('POST', '/api/machine/exec/list'),
  full('POST', '/api/machine/exec/stop'),
  full('POST', '/api/machine/computer-use'),
  full('GET', COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH),
  full('PUT', COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH),
  full('POST', PORT_FORWARD_API_PATH),
  full('GET', PORT_FORWARD_API_PATH),
  full('DELETE', PORT_FORWARD_API_PATH),
  full('DELETE', `${PORT_FORWARD_API_PATH}/:tunnelId`),
  full('GET', LOCAL_PREVIEW_BOOKMARKS_API_PATH),
  full('POST', LOCAL_PREVIEW_BOOKMARKS_API_PATH),
  full('POST', LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH),
  full('DELETE', LOCAL_PREVIEW_BOOKMARKS_API_PATH),
  full('DELETE', `${LOCAL_PREVIEW_BOOKMARKS_MANAGED_API_PATH}/:id`),
  full('DELETE', `${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/:id`),
  full('POST', `${MINI_APPS_API_PATH}${MINI_APPS_DEPLOY_SUBPATH}`),
  full('GET', `${COLLAB_API_PATH}/targets`),
  full('GET', `${COLLAB_API_PATH}/tasks`),
  full('GET', `${COLLAB_API_PATH}/task`),
  full('GET', `${COLLAB_API_PATH}/session-history`),
  full('POST', `${COLLAB_API_PATH}/messages`),
  full('GET', `${COLLAB_API_PATH}/messages/pending`),
  full('POST', `${COLLAB_API_PATH}/messages/:messageId/redeem`),
  full('POST', `${COLLAB_API_PATH}/messages/:messageId/ack`),
  full('GET', `${QUICK_COLLAB_API_PATH}/pending`),
  full('POST', `${QUICK_COLLAB_API_PATH}/ack`),
  full('POST', `${QUICK_COLLAB_API_PATH}/mirror-reply`),
  full('POST', `${QUICK_COLLAB_API_PATH}/mirror-ack`),
  full('POST', `${QUICK_COLLAB_API_PATH}/mcp/list`),
  full('POST', `${QUICK_COLLAB_API_PATH}/mcp/add`),
  full('POST', `${QUICK_COLLAB_API_PATH}/mcp/remove`),
  full('POST', `${QUICK_COLLAB_API_PATH}/mcp/send`),
  full('POST', `${QUICK_COLLAB_API_PATH}/threads/:threadId/close`),
  full('POST', `${QUICK_COLLAB_VOTE_API_PATH}/create`),
  full('GET', `${QUICK_COLLAB_VOTE_API_PATH}/:id`),
  full('POST', `${QUICK_COLLAB_VOTE_API_PATH}/:id/cast`),
  full('POST', `${QUICK_COLLAB_VOTE_API_PATH}/:id/close`),
  full('POST', `${COLLAB_API_PATH}${SESSION_CONTROL_COLLAB_PATHS.RENAME}`),
  full('POST', `${COLLAB_API_PATH}${SESSION_CONTROL_COLLAB_PATHS.CREATE}`),
  { method: 'POST', path: `${server}/heartbeat`, roles: [NODE_ROLE.FULL, NODE_ROLE.CONTROLLED] },
  { method: 'GET', path: `${server}/health/daemon`, roles: [NODE_ROLE.FULL, NODE_ROLE.CONTROLLED] },
  { method: 'POST', path: '/api/qr-auth/create', roles: [NODE_ROLE.FULL, NODE_ROLE.CONTROLLED] },
  full('POST', `${server}/machine-direct-upload`),
  full('POST', `${server}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}`),
  full('POST', `${server}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}/:uploadId/parts`),
  full('POST', `${server}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}/:uploadId/commit`),
  full('POST', `${server}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.DOWNLOADS}/:attachmentId`),
  full('POST', `${server}/machine-direct-fetch`),
  full('POST', `${server}/machine-file-handle`),
  full('POST', `${server}/upload`),
  full('GET', `${server}/uploads/:attachmentId/download`),
  full('GET', `${server}/${WORKER_SESSION_SNAPSHOT_ROUTE_SEGMENT}`),
  full('GET', `${server}/sessions`),
  full('GET', `${server}/sub-sessions`),
  full('PUT', `${server}/sessions/:name`),
  full('DELETE', `${server}/sessions/:name`),
  full('DELETE', `${server}/sub-sessions/:subId`),
  full('POST', `${server}/bindings`),
  full('DELETE', `${server}/bindings`),
  full('GET', `${server}/shared-context/runtime-config/daemon`),
  full('POST', `${server}/shared-context/compress-proxy`),
  full('POST', `${server}/shared-context/processed`),
  full('POST', `${server}/shared-context/supersede`),
  full('POST', `${server}/shared-context/authored-bindings`),
  full('POST', `${server}/shared-context/resolve-namespace`),
  full('GET', `${server}/supervision/user-defaults/daemon`),
  full('PUT', `${server}/supervision/user-defaults/daemon`),
  full('GET', `${server}/${CLI_CONTROL_DAEMON_SUBPATH}`),
  full('GET', `${server}/repo-callbacks/daemon`),
  full('GET', `${server}${CHANNEL_DAEMON_BOTS_SUBPATH}`),
  full('POST', `${server}${CHANNEL_DAEMON_BOTS_SUBPATH}/:botId/status`),
  full('POST', `${server}${CHANNEL_DAEMON_BOTS_SUBPATH}/:botId/outbound`),
  full('POST', `${server}/${USAGE_INGEST_ROUTE_SUFFIX}`),
  full('POST', '/api/outbound'),
  full('GET', CLOUD_DOCS_API_PATH),
  full('GET', CLOUD_DOC_SEARCH_API_PATH),
  full('POST', CLOUD_DOC_SEARCH_API_PATH),
  full('GET', CLOUD_DOC_INDEX_STATUS_API_PATH),
  full('POST', `${CLOUD_DOCS_API_PATH}/folders/:id${CLOUD_DOC_REINDEX_SUBPATH}`),
  full('POST', `${CLOUD_DOCS_API_PATH}/folders/:id${CLOUD_DOC_WIKI_INDEX_SUBPATH}`),
  full('POST', `${CLOUD_DOCS_API_PATH}/:id${CLOUD_DOC_REINDEX_SUBPATH}`),
  full('GET', `${CLOUD_DOCS_API_PATH}/skill-index`),
  full('POST', `${CLOUD_DOCS_API_PATH}${CLOUD_DOCS_IDENTITY_AUTH_SUBPATH}`),
  full('GET', `${CLOUD_DOCS_API_PATH}/teams`),
  full('GET', `${CLOUD_DOCS_API_PATH}/shares/:targetKind/:id`),
  full('POST', `${CLOUD_DOCS_API_PATH}/shares`),
  full('DELETE', `${CLOUD_DOCS_API_PATH}/shares/:shareId`),
  full('POST', `${CLOUD_DOCS_API_PATH}/folders`),
  full('PATCH', `${CLOUD_DOCS_API_PATH}/folders/:id`),
  full('DELETE', `${CLOUD_DOCS_API_PATH}/folders/:id`),
  full('POST', `${CLOUD_DOCS_API_PATH}/blank`),
  full('POST', `${CLOUD_DOCS_API_PATH}${CLOUD_DOCS_DOCBUILDER_SUBPATH}`),
  full('POST', `${CLOUD_DOCS_API_PATH}/files`),
  full('POST', `${CLOUD_DOCS_API_PATH}/:id${CLOUD_DOCS_DOCBUILDER_SUBPATH}`),
  full('POST', `${CLOUD_DOCS_API_PATH}/:id${CLOUD_DOCS_CONVERT_SUBPATH}`),
  full('POST', `${CLOUD_DOCS_API_PATH}/:id${CLOUD_DOCS_INSPECT_SUBPATH}`),
  full('POST', `${CLOUD_DOCS_API_PATH}/:id${CLOUD_DOCS_OPS_SUBPATH}`),
  full('GET', `${CLOUD_DOCS_API_PATH}/:id${CLOUD_DOCS_OPS_SUBPATH}/:opId`),
  full('GET', `${CLOUD_DOCS_API_PATH}/:id${CLOUD_DOCS_DOC_STATE_SUBPATH}`),
  full('PUT', `${CLOUD_DOCS_API_PATH}/:id${CLOUD_DOCS_FILE_SUBPATH}`),
  full('POST', `/api${CLOUD_DOCS_AUTO_SUMMARY_HEARTBEAT_PATH}`),
  full('POST', `${CLOUD_DOCS_API_PATH}/:id${CLOUD_DOCS_AUTO_SUMMARY_SUBPATH}`),
  full('POST', `${CLOUD_DOCS_API_PATH}/:id${CLOUD_DOCS_AUTO_SUMMARY_START_SUBPATH}`),
  full('POST', `${CLOUD_DOCS_API_PATH}/:id${CLOUD_DOCS_AUTO_SUMMARY_FAIL_SUBPATH}`),
  full('GET', `${CLOUD_DOCS_API_PATH}/:id/content`),
  full('PUT', `${CLOUD_DOCS_API_PATH}/:id/content`),
  full('GET', `${CLOUD_DOCS_API_PATH}/:id/download`),
  full('PATCH', `${CLOUD_DOCS_API_PATH}/:id`),
  full('DELETE', `${CLOUD_DOCS_API_PATH}/:id`),
  full('GET', RECENT_DOCUMENTS_API_PATH),
  // Current and released clients use the serverId mount for pod affinity.
  full('GET', `${server}/cron`),
  full('POST', `${server}/cron`),
  full('PUT', `${server}/cron/:id`),
  full('DELETE', `${server}/cron/:id`),
  full('PATCH', `${server}/cron/:id/status`),
  // Dedicated external-CLI restricted cron mount: old servers without this entry fail closed 403/404.
  full('GET', `${server}/${CRON_RESTRICTED_ROUTE_SEGMENT}`),
  full('POST', `${server}/${CRON_RESTRICTED_ROUTE_SEGMENT}`),
  full('PUT', `${server}/${CRON_RESTRICTED_ROUTE_SEGMENT}/:id`),
  full('DELETE', `${server}/${CRON_RESTRICTED_ROUTE_SEGMENT}/:id`),
  full('PATCH', `${server}/${CRON_RESTRICTED_ROUTE_SEGMENT}/:id/status`),
  full('GET', `${server}/${CRON_RESTRICTED_ROUTE_SEGMENT}/executions`),
  full('GET', `${server}/${CRON_RESTRICTED_ROUTE_SEGMENT}/:id/executions`),
  // Dedicated versioned write mounts for managedTargetOnly MCP command jobs:
  // old servers never registered these routes, so mixed-version writes fail closed before any DB change.
  full('POST', `${server}/${CRON_MANAGED_ROUTE_SEGMENT}`),
  full('PUT', `${server}/${CRON_MANAGED_ROUTE_SEGMENT}/:id`),
  full('POST', `${server}/${CRON_RESTRICTED_MANAGED_ROUTE_SEGMENT}`),
  full('PUT', `${server}/${CRON_RESTRICTED_MANAGED_ROUTE_SEGMENT}/:id`),
  full('GET', MCP_EXTENSIONS_API_PATH),
  full('POST', MCP_EXTENSIONS_INVOKE_API_PATH),
  full('POST', '/api/shared-context/memory/:id/retire'),
  full('GET', '/api/shared-context/memory/:id/retire'),
];

type CompiledDaemonTokenRoute = {
  route: DaemonTokenRoute;
  segments: string[];
};

const compileDaemonTokenRoutes = (routes: readonly DaemonTokenRoute[]): CompiledDaemonTokenRoute[] =>
  routes.map((route) => ({
    route,
    segments: route.path.split('/'),
  }));

const compiled = compileDaemonTokenRoutes(DAEMON_TOKEN_ROUTES);

/** Match a declared route allowlist against the raw URL path. */
export function matchDeclaredDaemonTokenRoute(
  routes: readonly DaemonTokenRoute[],
  method: string,
  path: string,
  role: NodeRole,
): DaemonTokenRoute | undefined {
  const segments = path.split('?')[0]!.split('/');
  const entries = routes === DAEMON_TOKEN_ROUTES ? compiled : compileDaemonTokenRoutes(routes);
  return entries.find(({ route, segments: pattern }) => route.method === method
    && route.roles.includes(role)
    && pattern.length === segments.length
    && pattern.every((segment, i) => segment.startsWith(':') ? Boolean(segments[i]) : segment === segments[i]))?.route;
}

/** Strict literal-path predicate for plugin-declared FULL daemon routes (no params/wildcards/queries). */
export function isLiteralPluginDaemonTokenPath(path: string): boolean {
  return (
    typeof path === 'string'
    && path.startsWith('/api/')
    && path.length > 5
    && !path.endsWith('/')
    && !path.includes('//')
    && !path.includes('*')
    && !path.includes('?')
    && !/\s/.test(path)
    && !path.includes(':')
    && !path.includes('{')
    && !path.includes('}')
  );
}

/** Match strictly by literal HTTP method, literal path, and role (no :param expansion). */
export function matchLiteralDaemonTokenRoute(
  routes: readonly DaemonTokenRoute[],
  method: string,
  path: string,
  role: NodeRole,
): DaemonTokenRoute | undefined {
  const rawPath = path.split('?')[0]!;
  if (!isLiteralPluginDaemonTokenPath(rawPath)) return undefined;
  return routes.find((route) =>
    route.method === method
    && route.roles.includes(role)
    && isLiteralPluginDaemonTokenPath(route.path)
    && route.path === rawPath);
}

/** Match the raw URL path, as Hono does: encoded identifiers stay one segment. */
export function matchDaemonTokenRoute(method: string, path: string, role: NodeRole): DaemonTokenRoute | undefined {
  return matchDeclaredDaemonTokenRoute(DAEMON_TOKEN_ROUTES, method, path, role);
}

/** Shared client-side admission check. Preserve the path AND pod-sticky query. */
export function daemonApiUrl(base: string, method: DaemonHttpMethod, path: string): string {
  if (!matchDaemonTokenRoute(method, path, NODE_ROLE.FULL)) throw new Error(DAEMON_TOKEN_ROUTE_NOT_ALLOWED);
  return `${base.replace(/\/+$/, '')}${path}`;
}
