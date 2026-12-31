import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE, type SessionAgentType } from './agent-types.js';
import { AGY_SDK_PROVIDER_ID } from './agy-agent.js';
import { TRAE_CLI_PROVIDER_ID } from './trae-cli.js';
import { DOUBAO_CLI_PROVIDER_ID } from './doubao-cli.js';
import {
  AGENT_SKILL_FILE_NAME,
  AGENT_SKILLS_DIRECTORY_DISPLAY,
  BUILTIN_SKILL_NAMES,
} from './agent-skills.js';
import { CLOUD_DOC_CHAT_CITATION_PATTERN } from './cloud-docs.js';
import { REMOTE_DESKTOP_CHAT_CITATION_PATTERN } from './remote-desktop-reference.js';

/** Canonical shared contract for every IM.codes MCP-consuming runtime. */
export const MCP_TOOL_DISTRIBUTION_CONTRACT_VERSION = 1 as const;

export const MCP_TOOL_CATALOG_LIMITS = Object.freeze({
  PAGES: 64,
  TOOLS: 1_024,
});

export type McpToolHostDelivery =
  | 'shared_catalog_with_exact_fallback'
  | 'host_refresh_with_exact_fallback'
  | 'external_config_with_exact_fallback'
  | 'not_applicable';

export interface McpToolDistributionContract {
  agentType: SessionAgentType;
  delivery: McpToolHostDelivery;
  managedMcp: boolean;
  backendToolsAlreadyActive: true;
  boundedPublication: true;
  directCallRequiresPublishedSchema: true;
  exactFallback: boolean;
  reconnectColdHydration: boolean;
  boundary: 'managed_mcp' | 'external_mcp_config' | 'gateway_native' | 'raw_command';
}

interface McpToolRuntimeBoundary {
  delivery: McpToolHostDelivery;
  boundary: McpToolDistributionContract['boundary'];
}

/**
 * Exhaustive runtime census. `satisfies Record<SessionAgentType, ...>` makes a
 * newly-added provider a compile-time decision instead of silently inheriting
 * a provider-specific default.
 *
 * OpenClaw is gateway-native in this repository and does not mount the
 * IM.codes MCP server. Raw shell/script sessions have no tool host. The four
 * process CLIs consume this same server only when their own MCP configuration
 * mounts it; daemon publication/fallback semantics stay provider-neutral.
 */
export const MCP_TOOL_RUNTIME_BOUNDARIES = Object.freeze({
  'claude-code-sdk': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  [CLAUDE_CODE_CLI_SDK_AGENT_TYPE]: { delivery: 'external_config_with_exact_fallback', boundary: 'external_mcp_config' },
  'claude-code': { delivery: 'external_config_with_exact_fallback', boundary: 'external_mcp_config' },
  'codex-sdk': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  'qoder-sdk': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  codex: { delivery: 'external_config_with_exact_fallback', boundary: 'external_mcp_config' },
  'copilot-sdk': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  'cursor-headless': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  'opencode-sdk': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  opencode: { delivery: 'external_config_with_exact_fallback', boundary: 'external_mcp_config' },
  'grok-sdk': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  [AGY_SDK_PROVIDER_ID]: { delivery: 'external_config_with_exact_fallback', boundary: 'external_mcp_config' },
  qwen: { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  openclaw: { delivery: 'not_applicable', boundary: 'gateway_native' },
  'kimi-sdk': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  'hermes-acp': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  'deepseek-harness': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  pi: { delivery: 'shared_catalog_with_exact_fallback', boundary: 'managed_mcp' },
  'muse-code-sdk': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  'codebuddy-cn': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  'codebuddy-international': { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  [TRAE_CLI_PROVIDER_ID]: { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  [DOUBAO_CLI_PROVIDER_ID]: { delivery: 'host_refresh_with_exact_fallback', boundary: 'managed_mcp' },
  shell: { delivery: 'not_applicable', boundary: 'raw_command' },
  script: { delivery: 'not_applicable', boundary: 'raw_command' },
} as const satisfies Record<SessionAgentType, McpToolRuntimeBoundary>);

/**
 * This is a delivery classification, never an activation or authorization
 * table. All registered backend tools are already active. A runtime either
 * observes a complete same-connection catalog generation or invokes one exact
 * registered target through mcp_tool_search's original-schema fallback.
 */
export function getMcpToolDistributionContract(agentType: SessionAgentType): McpToolDistributionContract {
  const { delivery, boundary } = MCP_TOOL_RUNTIME_BOUNDARIES[agentType];
  const applies = delivery !== 'not_applicable';
  return Object.freeze({
    agentType,
    delivery,
    managedMcp: boundary === 'managed_mcp',
    backendToolsAlreadyActive: true,
    boundedPublication: true,
    directCallRequiresPublishedSchema: true,
    exactFallback: applies,
    reconnectColdHydration: applies,
    boundary,
  });
}

/**
 * Tracked model/developer guidance shared by process and transport runtimes.
 * Keep this provider-neutral: external hosts may support live refresh, while
 * the exact wrapper fallback is the safe same-turn path when they do not.
 */
export const MCP_TOOL_DISCOVERY_REFRESH_INSTRUCTIONS = [
  'All registered IM.codes MCP tools and backing services are already backend-active; discovery changes only a bounded callable-schema view and never installs, enables, authorizes, or grants authority.',
  'notifications/tools/list_changed is invalidation only: a supporting host must force a complete paginated tools/list refetch on the same connection and atomically replace its callable catalog, including the current model turn.',
  'A fresh or resumed connection is callable-ready only after a validated complete tools/list generation; missing generation requires cold hydration before direct calls.',
  'If the host exposes a lazy-tool bridge such as call_mcp_tool (with schema files under <appDataDir>/mcp/<serverName>/<toolName>.json) and neither mcp_tool_search nor direct mcp_<server>_<tool> functions exist in your callable tool list, do not call nonexistent mcp_tool_search or mcp_<server>_* names: outer wrapper keys (such as ServerName, ToolName, Arguments) follow the host wrapper schema, while the target schema file governs only the inner Arguments object — pass only fields declared in that target schema into Arguments (do NOT inject host UI wrapper fields like toolSummary into target Arguments unless declared there), and invoke call_mcp_tool directly (including for ocu / computer_use_* and cloud_docs). When mcp_tool_search IS listed in <mcp_servers> (Lazy catalog), do not call a nonexistent top-level mcp_tool_search function — invoke it through call_mcp_tool with ToolName="mcp_tool_search" and declared Arguments.',
  'Otherwise, if mcp_tool_search is present and the exact selected tool is absent from the host schema, call mcp_tool_search again with that exact tool name; every exact tool result includes its registered inputSchema and exact fallback target. Then call mcp_tool_search with fallbackCall { name, arguments } satisfying that schema; the wrapper invokes only that registered tool through its original validation and authority handler.',
  'Connected nodes, local daemons, and server plugins may expose dynamic external/remote MCP extensions not present in the initial static tools/list. Never infer unavailability from the initial tool list or fall back to raw shell workarounds when an external extension group applies (listed in <external-mcp-extensions> or list_machines): activate it via mcp_tool_search({ query: "group:<id>" }) (or search "extensions" / target node name or ID) and then call the published tool directly or via fallbackCall.',
  'For OCU, Open Computer Use, computer use, or computer control requests, never infer unavailability from the initial callable list: when mcp_tool_search is present, search the exact alias ocu to publish the bounded file-transfer-computer-use group, then query the selected exact tool name (computer_use_docs or computer_use_call) for the same generic inputSchema/fallback contract when its live schema is absent; in lazy call_mcp_tool mode without mcp_tool_search, read the computer_use_docs or computer_use_call schema file under <appDataDir>/mcp/<serverName>/<toolName>.json and invoke call_mcp_tool directly with declared Arguments only.',
  `When citing a Remote Desktop host or machine ID in chat, format it as \`${REMOTE_DESKTOP_CHAT_CITATION_PATTERN}\` using its canonical \`nodeId\` or \`serverId\` so the UI opens that Remote Desktop on click.`,
  'For Cloud Docs, 云文档, cloud doc, ONLYOFFICE, DocBuilder, or shared collaborative document tasks, never infer unavailability from the initial callable list: when mcp_tool_search is present, search "cloud doc", "云文档", or exact group "group:cloud-docs" via mcp_tool_search to publish cloud_docs (executes the unified imcodes cloud-docs CLI; start with `["list"]`, `["read","<docId>"]`, or `["docs"]`, and load detailed topics on demand with `["docs","--topic","quickstart|docx|xlsx|pptx|edit|convert|share|troubleshooting"]`, or pass fallbackCall { name: "cloud_docs", arguments }), or in lazy call_mcp_tool mode without mcp_tool_search read the cloud_docs schema file under <appDataDir>/mcp/<serverName>/<toolName>.json and invoke call_mcp_tool directly with declared Arguments only; in EVERY chat reply turn (including turn 2+, follow-ups, and after rename/edit) and EVERY mention within a reply, always cite `[CloudDoc: <name> | id=<docId>]` with the latest filename and `id=<docId>` (never drop `id=<docId>` on repeated mentions, and never output a bare filename, `` `<name>` ``, `<name> (id=...)`, or local Markdown link `[<name>](/path)`).',
  `Core built-in skills (${AGENT_SKILLS_DIRECTORY_DISPLAY}/<name>/${AGENT_SKILL_FILE_NAME}): read \`${BUILTIN_SKILL_NAMES.REMOTE_HOST_TOOLS}\` on demand before installing/improvising for host CLIs (xcodebuild/xcrun), playwright-cli/agent-browser/ego-browser, and exec_remote vs shell_session1 routing; read \`${BUILTIN_SKILL_NAMES.EGO_BROWSER}\` for logged-in desktop browser automation; read \`${BUILTIN_SKILL_NAMES.IMCODES_GUIDE}\` (or run \`imcodes guide\`) on demand when explaining IM.codes usage, setup, or troubleshooting.`,
  'Unknown or unregistered names, caller-supplied schemas, wildcard/prefix fallback, and full long-tail publication must fail closed.',
].join(' ');

export const MEMORY_MCP_SERVER_INSTRUCTIONS =
  `Cloud Docs (\`cdoc_*\`): EVERY turn and EVERY mention cite \`${CLOUD_DOC_CHAT_CITATION_PATTERN}\`. Remote Desktops: cite \`${REMOTE_DESKTOP_CHAT_CITATION_PATTERN}\`. External MCP: see \`<external-mcp-extensions>\` or \`mcp_tool_search\`.`;

export const MCP_TOOL_DISCOVERY_DESCRIPTION =
  'Use mcp_tool_search for one exact IM.codes tool/group. All are backend-active. After list_changed refetch every tools/list page; if the target stays absent, call again with exact fallbackCall { name, arguments }.';
