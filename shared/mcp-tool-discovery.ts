import { ALIAS_MCP_TOOLS } from './alias-types.js';
import { CAPABILITY_MCP_TOOL_NAMES } from './capability-management.js';
import { COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS } from './computer-use.js';
import { MEMORY_MCP_TOOL_NAMES } from './memory-mcp-contracts.js';
import { IMPORTANT_MEMORY_MCP_TOOL } from './important-memory.js';
import { MESSAGE_PIN_MCP_TOOLS } from './message-pins.js';
import { DELIVERABLE_MCP_TOOL_NAME_LIST } from './deliverables.js';
import { RECENT_TOPIC_MCP_TOOLS, RECENT_TOPIC_MCP_TOOL_NAME_LIST } from './recent-topics.js';
import { WORK_REPORT_MCP_TOOL_NAME_LIST } from './work-reports.js';
import { WORK_PLAN_MCP_TOOL_NAME_LIST } from './work-plans.js';
import { P2P_MCP_TOOL_NAME_LIST } from './p2p-mcp-tools.js';
import { REMOTE_EXEC_MAX_TIMEOUT_MS } from './remote-exec.js';
import { VOICE_HOTWORDS_MCP_TOOLS } from './voice-hotwords.js';
import {
  LOCAL_PREVIEW_BOOKMARKS_MCP_TOOL,
  LOCAL_PREVIEW_UI_ENTRY_PHRASE,
} from './local-preview-bookmarks.js';
import { MINI_APPS_MCP_GROUP, MINI_APPS_MCP_TOOL } from './mini-apps.js';
import { COLLAB_MCP_TOOL_NAME_LIST } from './cross-server-collab.js';
import { QUICK_COLLAB_MCP_TOOL_NAME_LIST } from './quick-collab-agents.js';
import { ADVISORY_COUNCIL_MCP_GROUP_ID, ADVISORY_COUNCIL_MCP_TOOL } from './advisory-council.js';
import { MOBILE_ASSISTANT_MCP_GROUP_ID, MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST } from './mobile-assistant.js';
import { ORG_UNIT_MCP_GROUP, ORG_UNIT_MCP_TOOL } from './org-units.js';
export {
  MCP_TOOL_DISCOVERY_DESCRIPTION,
  MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS,
} from './mcp-tool-distribution.js';

/** Protocol constants for the minimal MCP lazy-tool bootstrap surface. */
export const MCP_TOOL_DISCOVERY_NAME = 'mcp_tool_search' as const;

/**
 * Host catalog behavior negotiated out-of-band when a known MCP client cannot
 * consume the standard tools/list_changed invalidation during a live session.
 * STATIC_FULL stays entirely inside standard MCP: the first tools/list already
 * contains every registered schema, so no dynamic refresh is required.
 */
export const MCP_TOOL_CATALOG_MODES = Object.freeze({
  DYNAMIC: 'dynamic',
  STATIC_FULL: 'static_full',
} as const);
export type McpToolCatalogMode = typeof MCP_TOOL_CATALOG_MODES[keyof typeof MCP_TOOL_CATALOG_MODES];

export function parseMcpToolCatalogMode(value: unknown): McpToolCatalogMode {
  return value === MCP_TOOL_CATALOG_MODES.STATIC_FULL
    ? MCP_TOOL_CATALOG_MODES.STATIC_FULL
    : MCP_TOOL_CATALOG_MODES.DYNAMIC;
}

/**
 * One model-visible routing hint, attached to the discovery tool only.
 *
 * Do not publish this as MCP server instructions: some hosts compose server
 * instructions into every exposed tool definition, multiplying the same text
 * by the bootstrap tool count on every request.
 */
export const MCP_TOOL_GROUP_QUERY_PREFIX = 'group:' as const;

export interface McpToolGroupDefinition {
  id: string;
  /** Exact user/model phrases that safely select this bounded group. */
  aliases?: readonly string[];
  summary: string;
  tools: readonly string[];
}

/** Stable capability bundles. Search results expose only this bounded metadata. */
export const MCP_TOOL_GROUPS: readonly McpToolGroupDefinition[] = Object.freeze([
  Object.freeze({
    id: 'supervision',
    aliases: Object.freeze(['rename session', 'create session', 'pin session', '改名', '创建会话', '置顶', '不参与pair', 'session_rename', 'session_pin', 'session_create']),
    summary: 'Delegate work, report audits, and operate the supervised task lifecycle.',
    tools: Object.freeze([
      MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE, MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE, MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS,
      MEMORY_MCP_TOOL_NAMES.PAIR_LIST, MEMORY_MCP_TOOL_NAMES.PAIR_GET,
      MEMORY_MCP_TOOL_NAMES.PAIR_CREATE, MEMORY_MCP_TOOL_NAMES.PAIR_DISPATCH,
      MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE, MEMORY_MCP_TOOL_NAMES.PAIR_RESUME,
      MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE, MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN,
      MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND, MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT,
      MEMORY_MCP_TOOL_NAMES.PAIR_SET_MAX_CONCURRENCY, MEMORY_MCP_TOOL_NAMES.PAIR_GET_MAX_CONCURRENCY,
      MEMORY_MCP_TOOL_NAMES.PAIR_WORKSPACE_GC,
      MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY,
      MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_RECORD, MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_HISTORY,
      MEMORY_MCP_TOOL_NAMES.SEND_STOP, MEMORY_MCP_TOOL_NAMES.SESSION_RESTART,
      MEMORY_MCP_TOOL_NAMES.SESSION_CLOSE,
      MEMORY_MCP_TOOL_NAMES.SESSION_MODEL,
      MEMORY_MCP_TOOL_NAMES.SESSION_RENAME,
      MEMORY_MCP_TOOL_NAMES.SESSION_PIN,
      MEMORY_MCP_TOOL_NAMES.SESSION_CREATE,
      MEMORY_MCP_TOOL_NAMES.DELEGATION_REPLY,
      MEMORY_MCP_TOOL_NAMES.DESTROY_EXECUTION_CLONE,
      MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET, MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE, MEMORY_MCP_TOOL_NAMES.PAIR_TASK_CHECK,
      MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM,
      MEMORY_MCP_TOOL_NAMES.CALLBACK_UPDATE,
    ]),
  }),
  Object.freeze({
    id: 'memory-curation',
    summary: 'Recall, inspect, curate, archive, restore, update, and give feedback on memory.',
    tools: Object.freeze([
      MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY, IMPORTANT_MEMORY_MCP_TOOL,
      MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES,
      MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES, MEMORY_MCP_TOOL_NAMES.ARCHIVE_MEMORY,
      MEMORY_MCP_TOOL_NAMES.RESTORE_MEMORY, MEMORY_MCP_TOOL_NAMES.DELETE_MEMORY,
      MEMORY_MCP_TOOL_NAMES.UPDATE_MEMORY, MEMORY_MCP_TOOL_NAMES.MEMORY_FEEDBACK,
      MEMORY_MCP_TOOL_NAMES.SESSION_TEXT_HISTORY,
      MEMORY_MCP_TOOL_NAMES.SESSION_RUNTIME_IDENTITY_GET,
      MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_GET, MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_SET,
    ]),
  }),
  Object.freeze({
    id: 'session-identity',
    aliases: Object.freeze(['agent identity', 'session identity', 'refresh identity']),
    summary: 'Read, set, clear, and refresh synchronized Agent identity contracts.',
    tools: Object.freeze([
      MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_GET,
      MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET,
      MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR,
      MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH,
    ]),
  }),
  Object.freeze({
    id: 'scheduling',
    summary: 'Create, inspect, update, and cancel self-wake or targeted scheduled work.',
    tools: Object.freeze([
      MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF, MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF,
      MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF, MEMORY_MCP_TOOL_NAMES.CRON_CREATE,
      MEMORY_MCP_TOOL_NAMES.CRON_LIST, MEMORY_MCP_TOOL_NAMES.CRON_UPDATE,
      MEMORY_MCP_TOOL_NAMES.CRON_DELETE,
      MEMORY_MCP_TOOL_NAMES.CRON_PAUSE_SELF, MEMORY_MCP_TOOL_NAMES.CRON_RESUME_SELF,
      MEMORY_MCP_TOOL_NAMES.CRON_PAUSE, MEMORY_MCP_TOOL_NAMES.CRON_RESUME,
    ]),
  }),
  Object.freeze({
    id: 'deliverables',
    aliases: Object.freeze(['deliverable', 'deliverables', '交付物', '最近交付物']),
    summary: 'Save, list, search, and remove user deliverables (single files, docs, URLs, or groups).',
    tools: Object.freeze([...DELIVERABLE_MCP_TOOL_NAME_LIST]),
  }),
  Object.freeze({
    id: 'recent-topics',
    aliases: Object.freeze(['recent topic', 'recent topics', 'topic', 'topics', '最近话题', '话题']),
    summary: 'Record, update, list, and delete AI-maintained recent conversation topics with message anchors.',
    tools: Object.freeze([...RECENT_TOPIC_MCP_TOOL_NAME_LIST]),
  }),
  Object.freeze({
    id: 'work-reports',
    aliases: Object.freeze(['work report', 'work reports', 'work-reports', '工作汇报', '汇报', '日报', '周报']),
    summary: 'Submit, list, search, and delete structured work reports in the Work Reports Center.',
    tools: Object.freeze([...WORK_REPORT_MCP_TOOL_NAME_LIST]),
  }),
  Object.freeze({
    id: 'work-plans',
    aliases: Object.freeze(['work plan', 'work plans', 'work-plans', '工作计划', '计划']),
    summary: 'Create, update, list, and delete structured Work Plans linked to Work Reports.',
    tools: Object.freeze([...WORK_PLAN_MCP_TOOL_NAME_LIST]),
  }),
  Object.freeze({
    id: 'aliases-pins',
    summary: 'Manage exact aliases and persistent message pins without fuzzy-memory lookup.',
    tools: Object.freeze([
      ALIAS_MCP_TOOLS.SAVE, ALIAS_MCP_TOOLS.LIST, ALIAS_MCP_TOOLS.RESOLVE, ALIAS_MCP_TOOLS.DELETE,
      MESSAGE_PIN_MCP_TOOLS.SAVE, MESSAGE_PIN_MCP_TOOLS.LIST,
      MESSAGE_PIN_MCP_TOOLS.GET, MESSAGE_PIN_MCP_TOOLS.DELETE,
    ]),
  }),
  Object.freeze({
    id: 'managed-machines',
    aliases: Object.freeze(['machine', 'machines', 'rename machine', 'remark', 'group', 'groups', '受控节点', '重命名', '备注', '分组']),
    summary: 'List, rename, set remark, manage groups, and execute remote commands on authorized controlled machines.',
    tools: Object.freeze([
      MEMORY_MCP_TOOL_NAMES.LIST_MACHINES,
      MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE,
      MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_LIST,
      MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_STOP,
      MEMORY_MCP_TOOL_NAMES.RENAME_MACHINE,
      MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK,
      MEMORY_MCP_TOOL_NAMES.LIST_MACHINE_GROUPS,
      MEMORY_MCP_TOOL_NAMES.ADD_MACHINE_TO_GROUP,
      MEMORY_MCP_TOOL_NAMES.REMOVE_MACHINE_FROM_GROUP,
    ]),
  }),
  Object.freeze({
    id: 'file-transfer-computer-use',
    aliases: Object.freeze([
      'ocu',
      'open computer use',
      'computer use',
      'computer control',
      'rcu',
      'remote computer use',
      'ui tree',
      'ui tree blocklist',
      'ui树',
      '屏蔽应用',
    ]),
    summary: 'Transfer explicit files, operate authorized computer-use sessions, and manage the UI-tree blocklist.',
    tools: Object.freeze([
      MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE, MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE,
      MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS, MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL,
      MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_GET, MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_SET,
    ]),
  }),
  Object.freeze({
    id: 'capability-management',
    summary: 'List, install, inspect, activate, update, disable, restore, or uninstall managed capabilities.',
    tools: Object.freeze([...CAPABILITY_MCP_TOOL_NAMES]),
  }),
  Object.freeze({
    id: 'cloud-docs',
    aliases: Object.freeze(['cloud doc', 'cloud docs', 'cloud-docs', '云文档', '共享文档', 'shared doc', 'shared docs', 'onlyoffice', 'docbuilder', 'convert', 'documents', 'office', 'docx', 'xlsx', 'pptx']),
    summary: 'Run the unified imcodes cloud-docs CLI (list, read, create, mkdir, edit, ONLYOFFICE DocBuilder, convert, upload/download, delete, share, docs).',
    tools: Object.freeze([
      MEMORY_MCP_TOOL_NAMES.CLOUD_DOCS,
    ]),
  }),
  Object.freeze({
    id: 'port-forwarding',
    aliases: Object.freeze([
      'port forward',
      'port forwarding',
      'p2p',
      'tunnel',
      '端口转发',
      '端口映射',
      'local preview',
      'web preview',
      'bookmark',
      'bookmarks',
      '收藏夹',
      '本地预览',
      '端口收藏',
    ]),
    summary: `Open, list, and close E2E TCP port-forwarding tunnels and manage synced cards opened via ${LOCAL_PREVIEW_UI_ENTRY_PHRASE} (port_forward_*, local_preview_bookmarks_manage).`,
    tools: Object.freeze([
      MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN,
      MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_LIST,
      MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE,
      LOCAL_PREVIEW_BOOKMARKS_MCP_TOOL,
    ]),
  }),
  Object.freeze({
    id: 'voice-hotwords',
    aliases: Object.freeze(['voice hotwords', 'hotwords', '语音热词', '热词']),
    summary: 'Read and write synced project/user voice ASR hotwords (voice_hotwords_get, voice_hotwords_set).',
    tools: Object.freeze([
      VOICE_HOTWORDS_MCP_TOOLS.GET,
      VOICE_HOTWORDS_MCP_TOOLS.SET,
    ]),
  }),
  Object.freeze({
    id: 'p2p',
    aliases: Object.freeze(['team', 'discussion', 'team discussion', 'p2p discussion', '团队讨论']),
    summary: 'Start, inspect, list, and cancel Team P2P multi-agent discussions (p2p_start, p2p_status, p2p_list, p2p_cancel).',
    tools: Object.freeze([...P2P_MCP_TOOL_NAME_LIST]),
  }),
  Object.freeze({
    id: 'collab',
    aliases: Object.freeze(['cross server', 'cross machine', 'collab', 'quick collab', '@agent', '跨机器', '跨server', '跨机协作', '拉人', '踢人', '快速协作']),
    summary: 'Cross-machine tasks, messaging, history & quick-collab @agent roster/votes (collab_*, quick_collab_*).',
    tools: Object.freeze([...COLLAB_MCP_TOOL_NAME_LIST, ...QUICK_COLLAB_MCP_TOOL_NAME_LIST]),
  }),
  Object.freeze({
    id: MOBILE_ASSISTANT_MCP_GROUP_ID,
    aliases: Object.freeze([
      'mobile assistant',
      'personal assistant',
      'location',
      'alarm',
      'calendar',
      'reminder',
      'reminders',
      'sms',
      'message',
      'messages',
      '短信',
      '取件码',
      '闹钟',
      '位置',
      '定位',
      '日历',
      '日程',
      '提醒',
      '提醒事项',
      '贴身助理',
      '手机助理',
    ]),
    summary: 'Invoke the user personal mobile device assistant (status, location, alarms, calendar, reminders, SMS).',
    tools: Object.freeze([...MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST]),
  }),
  Object.freeze({
    id: ORG_UNIT_MCP_GROUP,
    aliases: Object.freeze(['org unit', 'org units', '组织树', '部门', 'OPC', '一人集团', '一人公司', '建部门', '董事长办公室', '董办', '董事长', 'Chairman', "Chairman's Office", '总经理办公室']),
    summary: 'Manage recursive org units, inherited identities, bindings, and batch init.',
    tools: Object.freeze([ORG_UNIT_MCP_TOOL]),
  }),
  Object.freeze({
    id: ADVISORY_COUNCIL_MCP_GROUP_ID,
    aliases: Object.freeze(['advisory council', 'advisor', 'advisors', '参谋团', '参谋']),
    summary: 'Configure 0-5 pinned heterogeneous advisors per Brain session (templates, custom, remove).',
    tools: Object.freeze([ADVISORY_COUNCIL_MCP_TOOL]),
  }),
  Object.freeze({
    id: MINI_APPS_MCP_GROUP,
    aliases: Object.freeze(['mini app', 'mini apps', 'mini-app', 'mini-apps', 'local app', 'local apps', 'imcodes apps', '小应用', '本地应用', '自建应用']),
    summary: `Create, start, stop, inspect, backup, deploy_remote, and uninstall daemon-supervised local Mini-Apps; open via ${LOCAL_PREVIEW_UI_ENTRY_PHRASE} (mini_apps_manage).`,
    tools: Object.freeze([MINI_APPS_MCP_TOOL]),
  }),
]);


/**
 * Core tools stay listed and callable WITHOUT a discovery round-trip.
 *
 * The stable bootstrap is deliberately limited to the tools needed to discover
 * peers, report delegated/audit work, operate the supervision state machine, and
 * perform basic memory recall/recording/source expansion. Scheduling and exact
 * aliases and verification-machine management are also core because agents
 * rely on them across ordinary turns and cached tool lists. Pins, general
 * machine control, file transfer, computer use, capability management and
 * memory administration remain explicit-on-demand.
 */
export const MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE: readonly string[] = Object.freeze([
  // delegation + pair creation + audit receipts
  MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE,
  MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE,
  MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS,
  MEMORY_MCP_TOOL_NAMES.PAIR_CREATE,
  // Pair inspection/config (pair_list, pair_get, pair max-concurrency) stays
  // out of the always-active bootstrap: it would push the dynamic catalog
  // over MCP_TOOL_SURFACE_BOOTSTRAP_BUDGET_BYTES. It remains discoverable via
  // group:supervision below.
  MEMORY_MCP_TOOL_NAMES.SEND_STOP,
  // Session recovery is a core control-plane action. It must be callable from
  // the first tools/list generation, including when the target session is too
  // unhealthy to participate in a discovery round-trip.
  MEMORY_MCP_TOOL_NAMES.SESSION_RESTART,
  // Quick peer audits remain live and must be callable without a discovery
  // round-trip from an auditor brief.
  MEMORY_MCP_TOOL_NAMES.PEER_AUDIT_REPLY,
  MEMORY_MCP_TOOL_NAMES.DELEGATION_REPLY,
  // memory basics + identity
  MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY,
  IMPORTANT_MEMORY_MCP_TOOL,
  MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
  MEMORY_MCP_TOOL_NAMES.SESSION_TEXT_HISTORY,
  MEMORY_MCP_TOOL_NAMES.SESSION_RUNTIME_IDENTITY_GET,
  // Refresh is a normal live-session operation and stays callable from a
  // cached bootstrap catalog. CRUD is discoverable as group:session-identity
  // so its schemas do not tax every unrelated turn.
  MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH,
  // Verification targets must remain callable from the initial catalog. They
  // are intentionally not lazy-loaded: an agent must be able to register or
  // validate an authorized real-device target before deciding how to test.
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_LIST,
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_SET,
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_REMOVE,
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_VERIFY,
  // Scheduling must work from cached tool lists and before a discovery turn.
  MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF,
  MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF,
  MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF,
  MEMORY_MCP_TOOL_NAMES.CRON_CREATE,
  MEMORY_MCP_TOOL_NAMES.CRON_LIST,
  MEMORY_MCP_TOOL_NAMES.CRON_UPDATE,
  MEMORY_MCP_TOOL_NAMES.CRON_DELETE,
  MEMORY_MCP_TOOL_NAMES.CRON_PAUSE_SELF,
  MEMORY_MCP_TOOL_NAMES.CRON_RESUME_SELF,
  MEMORY_MCP_TOOL_NAMES.CRON_PAUSE,
  MEMORY_MCP_TOOL_NAMES.CRON_RESUME,
  // Exact aliases are a normal prompt/reference primitive, not administration.
  ALIAS_MCP_TOOLS.SAVE,
  ALIAS_MCP_TOOLS.LIST,
  ALIAS_MCP_TOOLS.RESOLVE,
  ALIAS_MCP_TOOLS.DELETE,
  // Callback status updates are invoked directly from callback prompts.
  MEMORY_MCP_TOOL_NAMES.CALLBACK_UPDATE,
  // Interactive user questioning stays always-active (never compressed into mcp_tool_search).
  MEMORY_MCP_TOOL_NAMES.ASK_USER,
  // Core deliverables tracking stays always-active without discovery round-trips.
  ...DELIVERABLE_MCP_TOOL_NAME_LIST,
  // Work reports submission and lookup stay always-active without discovery round-trips.
  ...WORK_REPORT_MCP_TOOL_NAME_LIST,
  // Lightweight topic upsert stays always-active; list/delete discover via group:recent-topics.
  RECENT_TOPIC_MCP_TOOLS.RECORD,
]);

export function isDefaultActiveMcpTool(name: string): boolean {
  return MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE.includes(name);
}

export function getMcpToolGroupById(id: string): McpToolGroupDefinition | undefined {
  return MCP_TOOL_GROUPS.find((group) => group.id === id);
}

export const MCP_TOOL_DISCOVERY_LIMITS = Object.freeze({
  QUERY_CHARS: 160,
  RESULTS: 24,
});

export const MCP_TOOL_DISCOVERY_STATUS = Object.freeze({
  OK: 'ok',
  ERROR: 'error',
});

export const MCP_TOOL_DISCOVERY_REASON = Object.freeze({
  VALIDATION_FAILED: 'validation_failed',
});

export const LONG_RUNNING_MACHINE_MCP_TOOLS: ReadonlySet<string> = new Set([
  MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE,
  MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL,
  MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE,
  MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE,
]);

export const LONG_RUNNING_MACHINE_MCP_CALL_TIMEOUT_MS =
  Math.max(REMOTE_EXEC_MAX_TIMEOUT_MS, COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS) + 75_000;

/**
 * Build `@modelcontextprotocol/sdk` `Client.callTool` options: SDK defaults
 * `timeout` to 60s when omitted, so attach full machine headroom for long
 * machine execution/transfer tools (including `mcp_tool_search` fallbackCall),
 * while leaving ordinary calls unchanged (`undefined` when no `signal`).
 */
export function mcpClientCallOptions(
  toolName: string,
  signal?: AbortSignal,
  args?: unknown,
): { signal?: AbortSignal; timeout?: number } | undefined {
  let effectiveName = toolName;
  if (toolName === MCP_TOOL_DISCOVERY_NAME && args && typeof args === 'object' && !Array.isArray(args)) {
    const fallbackCall = (args as { fallbackCall?: unknown }).fallbackCall;
    if (fallbackCall && typeof fallbackCall === 'object' && !Array.isArray(fallbackCall)) {
      const targetName = (fallbackCall as { name?: unknown }).name;
      if (typeof targetName === 'string') effectiveName = targetName;
    }
  }
  const needsLongTimeout = LONG_RUNNING_MACHINE_MCP_TOOLS.has(effectiveName);
  if (!signal && !needsLongTimeout) return undefined;
  return {
    ...(signal ? { signal } : {}),
    ...(needsLongTimeout ? { timeout: LONG_RUNNING_MACHINE_MCP_CALL_TIMEOUT_MS } : {}),
  };
}
