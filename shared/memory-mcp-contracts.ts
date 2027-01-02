import { SESSION_TEXT_HISTORY_DEFAULT_LIMIT, SESSION_TEXT_HISTORY_MAX_LIMIT, SESSION_HISTORY_KINDS } from './session-history.js';
import { SEARCH_MEMORY_SOURCE_LIST } from './knowledge-mounts.js';
import {
  TASK_PAIR_AUTO_RESUME_SECONDS_DEFAULT,
  TASK_PAIR_MAX_AUTO_RESUME_SECONDS,
  TASK_PAIR_MAX_DEPENDENCIES,
  TASK_PAIR_PAUSE_MODES,
} from './task-pair-suspension.js';
import { TASK_PAIR_TITLE_ACCESS_MAX_USERS, TASK_PAIR_TITLE_ACCESS_MAX_USER_CHARS } from './task-pair-title-access.js';
import { MCP_ERROR_REASONS, isRecoverableMcpErrorReason, type MCPErrorReason } from './memory-mcp-errors.js';
import { SEND_COMMAND_DESCRIPTION } from './send-command-mode.js';
import { CROSS_PROJECT_FORCE_DESCRIPTION } from './cross-project-send.js';
import { MEMORY_FEATURE_FLAGS_BY_NAME } from './feature-flags.js';
import { MCP_FEATURE_FLAGS_BY_NAME } from './memory-mcp-feature-flags.js';
import { MEMORY_MCP_SOURCE_FIELDS } from './memory-mcp-provenance.js';
import { PREFERENCE_MAX_BYTES } from './preference-ingest.js';
import { EXECUTION_CLONE_KIND, EXECUTION_CLONE_PARENT_STAGES } from './execution-clone.js';
import {
  MACHINE_CONTROL_MODES,
  MACHINE_KVM_FEATURES,
} from './controlled-node-capabilities.js';
import {
  NODE_ROLE,
  ENROLLMENT_OSES,
  type NodeRole,
  REMOTE_EXEC_SHELLS,
  REMOTE_EXEC_DEFAULT_TIMEOUT_MS,
  REMOTE_EXEC_MIN_TIMEOUT_MS,
  REMOTE_EXEC_MAX_TIMEOUT_MS,
  REMOTE_EXEC_MAX_COMMAND_BYTES,
  REMOTE_EXEC_OUTCOMES,
  MACHINE_LIST_MAX_ITEMS,
} from './remote-exec.js';
import {
  COMPUTER_USE_DEFAULT_TIMEOUT_MS,
  COMPUTER_USE_DOC_TOPICS,
  COMPUTER_USE_DRAG_DURATION_MAX_MS,
  COMPUTER_USE_DRAG_DURATION_MIN_MS,
  COMPUTER_USE_MAX_ARGUMENT_BYTES,
  COMPUTER_USE_MAX_TIMEOUT_MS,
  COMPUTER_USE_MIN_TIMEOUT_MS,
  COMPUTER_USE_MULTI_MACHINE_DEFAULT_CONCURRENCY,
  COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY,
  COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS,
  COMPUTER_USE_SHELL_SESSION1_DEFAULT_TIMEOUT_MS,
  COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS,
  COMPUTER_USE_OUTCOMES,
  COMPUTER_USE_TOOLS,
  UI_TREE_BLOCKLIST_ACTION_LIST,
  UI_TREE_BLOCKLIST_MCP_TOOLS,
} from './computer-use.js';
import { FILE_TRANSFER_PATH_MAX_BYTES } from './transport/file-transfer.js';
import {
  PORT_FORWARD_LIMITS,
  PORT_FORWARD_TRANSPORTS,
  PORT_FORWARD_TRANSPORT_PREFS,
} from './port-forward.js';
import {
  TASK_PAIR_RESOURCE_CLAIM_ACTIONS,
  TASK_PAIR_RESOURCE_DEFAULT_TTL_MS,
  TASK_PAIR_RESOURCE_MAX_TTL_MS,
  TASK_PAIR_RESOURCE_MIN_TTL_MS,
  TASK_PAIR_RESOURCE_MODES,
} from './task-pair.js';
import {
  TASK_PAIR_WORKSPACE_PARAMETER_DESCRIPTION,
  TASK_PAIR_WORKSPACE_REQUESTS,
} from './task-pair-workspace.js';
import { MACHINE_FILE_TRANSFER_TRANSPORT } from './machine-direct-file-transfer.js';
import { TRANSPORT_EFFORT_LEVELS } from './effort-levels.js';
import {
  MACHINE_DISPLAY_NAME_MAX,
  MACHINE_TARGET_MAX,
  MACHINE_TARGET_PATTERN,
} from './machine-reference.js';
import { SERVER_REMARK_MAX_CHARS } from './server-remark.js';
import {
  CONTROLLED_NODE_ID_LENGTH,
  CONTROLLED_NODE_ID_PATTERN_SOURCE,
} from './controlled-node-identity.js';
import {
  PEER_AUDIT_FINDINGS_BYTES,
  PEER_AUDIT_VALIDATION_COUNT,
  PEER_AUDIT_VALIDATION_ITEM_BYTES,
  PEER_AUDIT_VALIDATION_KINDS,
  PEER_AUDIT_VALIDATION_OUTCOMES,
} from './peer-audit.js';
import {
  VOICE_HOTWORDS_MAX_ENTRIES,
  VOICE_HOTWORDS_MAX_RAW_CHARS,
  VOICE_HOTWORDS_MAX_TERM_CHARS,
  VOICE_HOTWORDS_MCP_TOOLS,
} from './voice-hotwords.js';
export { VOICE_HOTWORDS_MCP_TOOLS };
import { CRON_COMPLETION_POLICY, CRON_JOB_NAME_FIELD_DESC, CRON_PRECHECK_DEFAULTS } from './cron-types.js';
import { AGENT_DELEGATION_PURPOSES, AGENT_DELEGATION_REPLY_RESULT_BYTES } from './agent-delegation.js';
import {
  SUPERVISION_CI_SMOKE_STATUSES,
  SUPERVISION_MODES,
  SUPERVISION_TASK_AUDIT_POLICIES,
  SUPERVISION_TASK_CLASSIFICATIONS,
  SUPERVISION_TASK_FILE_OPERATIONS,
} from './supervision-config.js';
import {
  SUPERVISION_EXECUTION_CONFIG_REQUIRED_FIELDS,
  SUPERVISION_EXECUTION_POOL_KINDS,
  SUPERVISION_NO_POOL_DEFAULT_EXECUTION,
} from './supervision-execution-pool.js';
import {
  MEMORY_MCP_SEND_DELIVERY_MODES,
  type MemoryMcpSendDeliveryMode,
} from './session-send-delivery.js';
import {
  SESSION_IDENTITY_MCP_TOOLS,
  SESSION_IDENTITY_SCOPE_LIST,
  SESSION_IDENTITY_SCOPE_PARAM_DESCRIPTION,
  SESSION_IDENTITY_SET_ALL_PARAM_DESCRIPTION,
  SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS,
  SESSION_IDENTITY_PROJECT_MAX_CHARS,
  SESSION_IDENTITY_PAIR_MAX_CHARS,
  SESSION_IDENTITY_SESSION_MAX_CHARS,
  SESSION_IDENTITY_USER_MAX_CHARS,
} from './session-identity.js';
import { SUPERVISION_MCP_RETIRED_MESSAGE, SUPERVISION_MCP_TOOLS } from './supervision-mcp-tools.js';
import {
  VERIFICATION_MACHINE_KIND_LIST,
  VERIFICATION_MACHINE_MCP_TOOLS,
  VERIFICATION_MACHINE_SCOPE_LIST,
} from './verification-machine.js';
import { CALLBACK_MAX_METADATA_BYTES, CALLBACK_MAX_RELATED_TASK_ID_CHARS, CALLBACK_MAX_SOURCE_CHARS, CALLBACK_MAX_SUMMARY_CHARS, CALLBACK_MCP_TOOLS, CALLBACK_UPDATE_STATUSES } from './callback-types.js';
import { COLLAB_ATTACHMENT_RELAY_LIMITS, COLLAB_LIMITS, COLLAB_MCP_TOOLS, COLLAB_SEND_OUTCOMES } from './cross-server-collab.js';
import { QUICK_COLLAB_LIMITS, QUICK_COLLAB_MCP_TOOLS } from './quick-collab-agents.js';
import {
  ADVISORY_COUNCIL_ACTIONS,
  ADVISORY_COUNCIL_MAX_ADVISORS,
  ADVISORY_COUNCIL_MAX_TIMEOUT_SEC,
  ADVISORY_COUNCIL_MCP_TOOL,
  ADVISORY_COUNCIL_MIN_TIMEOUT_SEC,
  ADVISORY_COUNCIL_REVIEW_KINDS,
} from './advisory-council.js';
import { QUICK_COLLAB_VOTE_ACTIONS, QUICK_COLLAB_VOTE_VISIBILITIES } from './quick-collab-votes.js';
export {
  MEMORY_MCP_SEND_DELIVERY_MODES,
  type MemoryMcpSendDeliveryMode,
};

export const MEMORY_MCP_TOOL_NAMES = {
  SEARCH_MEMORY: 'search_memory',
  LIST_MEMORY_SUMMARIES: 'list_memory_summaries',
  GET_MEMORY_SOURCES: 'get_memory_sources',
  ARCHIVE_MEMORY: 'archive_memory',
  RESTORE_MEMORY: 'restore_memory',
  DELETE_MEMORY: 'delete_memory',
  UPDATE_MEMORY: 'update_memory',
  MEMORY_FEEDBACK: 'memory_feedback',
  SAVE_OBSERVATION: 'save_observation',
  SAVE_PREFERENCE: 'save_preference',
  MEMORY_INJECTION_GET: 'memory_injection_get',
  MEMORY_INJECTION_SET: 'memory_injection_set',
  SESSION_IDENTITY_GET: SESSION_IDENTITY_MCP_TOOLS.GET,
  SESSION_IDENTITY_SET: SESSION_IDENTITY_MCP_TOOLS.SET,
  SESSION_IDENTITY_CLEAR: SESSION_IDENTITY_MCP_TOOLS.CLEAR,
  SESSION_IDENTITY_REFRESH: SESSION_IDENTITY_MCP_TOOLS.REFRESH,
  VERIFICATION_MACHINE_LIST: VERIFICATION_MACHINE_MCP_TOOLS.LIST,
  VERIFICATION_MACHINE_SET: VERIFICATION_MACHINE_MCP_TOOLS.SET,
  VERIFICATION_MACHINE_REMOVE: VERIFICATION_MACHINE_MCP_TOOLS.REMOVE,
  VERIFICATION_MACHINE_VERIFY: VERIFICATION_MACHINE_MCP_TOOLS.VERIFY,
  PEER_AUDIT_REPLY: 'peer_audit_reply',
  DELEGATION_REPLY: 'delegation_reply',
  SEND_LIST_TARGETS: 'send_list_targets',
  PAIR_LIST: 'pair_list',
  PAIR_GET: 'pair_get',
  PAIR_CREATE: 'pair_create',
  PAIR_DISPATCH: 'pair_dispatch',
  PAIR_CLOSE: 'pair_close',
  PAIR_PAUSE: 'pair_pause',
  PAIR_RESUME: 'pair_resume',
  PAIR_REASSIGN: 'pair_reassign',
  PAIR_NEXT_ROUND: 'pair_next_round',
  PAIR_VERDICT: 'pair_verdict',
  PAIR_SET_MAX_CONCURRENCY: 'pair_set_max_concurrency',
  PAIR_GET_MAX_CONCURRENCY: 'pair_get_max_concurrency',
  PAIR_WORKSPACE_GC: 'pair_workspace_gc',
  PAIR_HISTORY: 'pair_history',
  PAIR_DECISION_RECORD: 'pair_decision_record',
  PAIR_DECISION_HISTORY: 'pair_decision_history',
  SESSION_TEXT_HISTORY: 'session_history',
  SESSION_RUNTIME_IDENTITY_GET: 'session_runtime_identity_get',
  SESSION_RESTART: 'session_restart',
  SESSION_CLOSE: 'session_close',
  SESSION_MODEL: 'session_model',
  SESSION_RENAME: 'session_rename',
  SESSION_PIN: 'session_pin',
  SESSION_CREATE: 'session_create',
  SEND_MESSAGE: 'send_message',
  SEND_IM_MESSAGE: 'send_im_message',
  SUPERVISION_TASK_START: 'supervision_task_start',
  SUPERVISION_TASK_UPDATE: 'supervision_task_update',
  SUPERVISION_TASK_FINISH: 'supervision_task_finish',
  SUPERVISION_INTEGRATION_PREFLIGHT: 'supervision_integration_preflight',
  SUPERVISION_INTEGRATION_FINALIZE: 'supervision_integration_finalize',
  SUPERVISION_TASK_FILE_EVENT: 'supervision_task_file_event',
  PAIR_TASK_GET: 'pair_task_get',
  PAIR_TASK_UPDATE: 'pair_task_update',
  PAIR_TASK_CHECK: 'pair_task_check',
  PAIR_RESOURCE_CLAIM: 'pair_resource_claim',
  CALLBACK_UPDATE: CALLBACK_MCP_TOOLS.UPDATE,
  SEND_STOP: 'send_stop',
  DESTROY_EXECUTION_CLONE: 'destroy_execution_clone',
  CRON_CREATE_SELF: 'cron_create_self',
  CRON_UPDATE_SELF: 'cron_update_self',
  CRON_CANCEL_SELF: 'cron_cancel_self',
  CRON_CREATE: 'cron_create',
  CRON_LIST: 'cron_list',
  CRON_UPDATE: 'cron_update',
  CRON_DELETE: 'cron_delete',
  CRON_PAUSE_SELF: 'cron_pause_self',
  CRON_RESUME_SELF: 'cron_resume_self',
  CRON_PAUSE: 'cron_pause',
  CRON_RESUME: 'cron_resume',
  // Machine remote-exec surface — FULL-only (see FULL_ONLY_MCP_TOOLS).
  LIST_MACHINES: 'list_machines',
  EXEC_REMOTE: 'exec_remote',
  EXEC_REMOTE_LIST: 'exec_remote_list',
  EXEC_REMOTE_STOP: 'exec_remote_stop',
  SEND_FILE_TO_MACHINE: 'send_file_to_machine',
  FETCH_FILE_FROM_MACHINE: 'fetch_file_from_machine',
  COMPUTER_USE_DOCS: 'computer_use_docs',
  COMPUTER_USE_CALL: 'computer_use_call',
  UI_TREE_BLOCKLIST_GET: UI_TREE_BLOCKLIST_MCP_TOOLS.GET,
  UI_TREE_BLOCKLIST_SET: UI_TREE_BLOCKLIST_MCP_TOOLS.SET,
  CLOUD_DOCS: 'cloud_docs',
  PORT_FORWARD_OPEN: 'port_forward_open',
  PORT_FORWARD_LIST: 'port_forward_list',
  PORT_FORWARD_CLOSE: 'port_forward_close',
  RENAME_MACHINE: 'rename_machine',
  SET_MACHINE_REMARK: 'set_machine_remark',
  LIST_MACHINE_GROUPS: 'list_machine_groups',
  ADD_MACHINE_TO_GROUP: 'add_machine_to_group',
  REMOVE_MACHINE_FROM_GROUP: 'remove_machine_from_group',
  ASK_USER: 'ask_user',
  COLLAB_LIST_TARGETS: COLLAB_MCP_TOOLS.LIST_TARGETS,
  COLLAB_LIST_TASKS: COLLAB_MCP_TOOLS.LIST_TASKS,
  COLLAB_GET_TASK: COLLAB_MCP_TOOLS.GET_TASK,
  COLLAB_SEND: COLLAB_MCP_TOOLS.SEND,
  COLLAB_SESSION_HISTORY: COLLAB_MCP_TOOLS.SESSION_HISTORY,
  QUICK_COLLAB_LIST: QUICK_COLLAB_MCP_TOOLS.LIST,
  QUICK_COLLAB_ADD: QUICK_COLLAB_MCP_TOOLS.ADD,
  QUICK_COLLAB_REMOVE: QUICK_COLLAB_MCP_TOOLS.REMOVE,
  QUICK_COLLAB_SEND: QUICK_COLLAB_MCP_TOOLS.SEND,
  QUICK_COLLAB_VOTE: QUICK_COLLAB_MCP_TOOLS.VOTE,
  ADVISORY_COUNCIL_MANAGE: ADVISORY_COUNCIL_MCP_TOOL,
} as const;

/** Structured pair close actions; lifecycle semantics are delegated to the marker state machine. */
export const MEMORY_MCP_PAIR_CLOSE_ACTIONS = ['done', 'cancel'] as const;
export type MemoryMcpPairCloseAction = typeof MEMORY_MCP_PAIR_CLOSE_ACTIONS[number];

export type MemoryMcpToolName = (typeof MEMORY_MCP_TOOL_NAMES)[keyof typeof MEMORY_MCP_TOOL_NAMES];

export const MEMORY_MCP_TOOL_NAME_LIST = [
  MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY,
  MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES,
  MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
  MEMORY_MCP_TOOL_NAMES.ARCHIVE_MEMORY,
  MEMORY_MCP_TOOL_NAMES.RESTORE_MEMORY,
  MEMORY_MCP_TOOL_NAMES.DELETE_MEMORY,
  MEMORY_MCP_TOOL_NAMES.UPDATE_MEMORY,
  MEMORY_MCP_TOOL_NAMES.MEMORY_FEEDBACK,
  MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
  MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
  MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_GET,
  MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_SET,
  MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_GET,
  MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET,
  MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR,
  MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH,
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_LIST,
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_SET,
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_REMOVE,
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_VERIFY,
  // Quick peer audits are a live, user-invoked channel; only the supervision
  // task-path tools below are retired.
  MEMORY_MCP_TOOL_NAMES.PEER_AUDIT_REPLY,
  MEMORY_MCP_TOOL_NAMES.DELEGATION_REPLY,
  MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS,
  MEMORY_MCP_TOOL_NAMES.PAIR_LIST,
  MEMORY_MCP_TOOL_NAMES.PAIR_GET,
  MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY,
  MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_RECORD,
  MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_HISTORY,
  MEMORY_MCP_TOOL_NAMES.PAIR_CREATE,
  MEMORY_MCP_TOOL_NAMES.PAIR_DISPATCH,
  MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE,
  MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE,
  MEMORY_MCP_TOOL_NAMES.PAIR_RESUME,
  MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN,
  MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND,
  MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT,
  MEMORY_MCP_TOOL_NAMES.PAIR_SET_MAX_CONCURRENCY,
  MEMORY_MCP_TOOL_NAMES.PAIR_GET_MAX_CONCURRENCY,
  MEMORY_MCP_TOOL_NAMES.PAIR_WORKSPACE_GC,
  MEMORY_MCP_TOOL_NAMES.SESSION_TEXT_HISTORY,
  MEMORY_MCP_TOOL_NAMES.SESSION_RUNTIME_IDENTITY_GET,
  MEMORY_MCP_TOOL_NAMES.SESSION_RESTART,
  MEMORY_MCP_TOOL_NAMES.SESSION_CLOSE,
  MEMORY_MCP_TOOL_NAMES.SESSION_MODEL,
  MEMORY_MCP_TOOL_NAMES.SESSION_RENAME,
  MEMORY_MCP_TOOL_NAMES.SESSION_PIN,
  MEMORY_MCP_TOOL_NAMES.SESSION_CREATE,
  MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE,
  MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE,
  MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET,
  MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE,
  MEMORY_MCP_TOOL_NAMES.PAIR_TASK_CHECK,
  MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM,
  MEMORY_MCP_TOOL_NAMES.CALLBACK_UPDATE,
  MEMORY_MCP_TOOL_NAMES.SEND_STOP,
  MEMORY_MCP_TOOL_NAMES.DESTROY_EXECUTION_CLONE,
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
  MEMORY_MCP_TOOL_NAMES.LIST_MACHINES,
  MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE,
  MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_LIST,
  MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_STOP,
  MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE,
  MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE,
  MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS,
  MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL,
  MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_GET,
  MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_SET,
  MEMORY_MCP_TOOL_NAMES.CLOUD_DOCS,
  MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN,
  MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_LIST,
  MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE,
  MEMORY_MCP_TOOL_NAMES.RENAME_MACHINE,
  MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK,
  MEMORY_MCP_TOOL_NAMES.LIST_MACHINE_GROUPS,
  MEMORY_MCP_TOOL_NAMES.ADD_MACHINE_TO_GROUP,
  MEMORY_MCP_TOOL_NAMES.REMOVE_MACHINE_FROM_GROUP,
  MEMORY_MCP_TOOL_NAMES.ASK_USER,
  MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TARGETS,
  MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TASKS,
  MEMORY_MCP_TOOL_NAMES.COLLAB_GET_TASK,
  MEMORY_MCP_TOOL_NAMES.COLLAB_SEND,
  MEMORY_MCP_TOOL_NAMES.COLLAB_SESSION_HISTORY,
  MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_LIST,
  MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_ADD,
  MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_REMOVE,
  MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_SEND,
  MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_VOTE,
  MEMORY_MCP_TOOL_NAMES.ADVISORY_COUNCIL_MANAGE,
] as const satisfies readonly MemoryMcpToolName[];

/**
 * The pre-pairs supervision surface is retained only for decoding stored
 * history and migration.  It is deliberately not part of the advertised MCP
 * catalog.  Keep this list in one shared place so tools/list, discovery and
 * direct-call retirement errors cannot drift apart.
 */
export const RETIRED_SUPERVISION_MCP_TOOL_NAMES = Object.freeze([
  MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_START,
  MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_UPDATE,
  MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_FINISH,
  MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_PREFLIGHT,
  MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_FINALIZE,
  MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_FILE_EVENT,
  SUPERVISION_MCP_TOOLS.INTENT,
  SUPERVISION_MCP_TOOLS.LIST,
  SUPERVISION_MCP_TOOLS.GET,
  SUPERVISION_MCP_TOOLS.RECOVER,
  SUPERVISION_MCP_TOOLS.HOUSEKEEPING,
] as const);
export type RetiredSupervisionMcpToolName = typeof RETIRED_SUPERVISION_MCP_TOOL_NAMES[number];
export const RETIRED_SUPERVISION_MCP_TOOL_SET: ReadonlySet<string> = new Set(RETIRED_SUPERVISION_MCP_TOOL_NAMES);
export const RETIRED_SUPERVISION_MCP_MESSAGE = SUPERVISION_MCP_RETIRED_MESSAGE;

export const RETIRED_MEMORY_MCP_TOOL_NAMES = Object.freeze([
  MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
  MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
] as const);
export const RETIRED_MEMORY_MCP_TOOL_SET: ReadonlySet<string> = new Set(RETIRED_MEMORY_MCP_TOOL_NAMES);

export const SUPERVISION_INTEGRATION_PREFLIGHT_REQUIRED_FIELDS = [
  'assignmentId', 'revision', 'auditAttemptId', 'auditRevision', 'verdict',
  'integrationOwner', 'pushRemoteRef',
] as const;

export const SUPERVISION_INTEGRATION_FINALIZATION_REQUIRED_FIELDS = [
  ...SUPERVISION_INTEGRATION_PREFLIGHT_REQUIRED_FIELDS,
  'commitSha', 'pushResult',
] as const;

export const SUPERVISION_INTEGRATION_FINALIZATION_RECORD_ONLY_FIELDS = [
  'ownedFiles', 'integrationManifest', 'stagedPaths', 'conflictedPaths',
  'untrackedOtherOwnerPaths',
] as const;

/**
 * Tools available ONLY to FULL nodes. A controlled node never advertises these
 * (and structurally never even starts the memory MCP server) — the explicit gate
 * here is the shared role check the spec requires (10.12).
 */
export const FULL_ONLY_MCP_TOOLS: ReadonlySet<MemoryMcpToolName> = new Set([
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_LIST,
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_SET,
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_REMOVE,
  MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_VERIFY,
  MEMORY_MCP_TOOL_NAMES.LIST_MACHINES,
  MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE,
  MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_LIST,
  MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_STOP,
  MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE,
  MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE,
  MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS,
  MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL,
  MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_GET,
  MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_SET,
  MEMORY_MCP_TOOL_NAMES.CLOUD_DOCS,
  MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN,
  MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_LIST,
  MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE,
  MEMORY_MCP_TOOL_NAMES.RENAME_MACHINE,
  MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK,
  MEMORY_MCP_TOOL_NAMES.LIST_MACHINE_GROUPS,
  MEMORY_MCP_TOOL_NAMES.ADD_MACHINE_TO_GROUP,
  MEMORY_MCP_TOOL_NAMES.REMOVE_MACHINE_FROM_GROUP,
  MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TARGETS,
  MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TASKS,
  MEMORY_MCP_TOOL_NAMES.COLLAB_GET_TASK,
  MEMORY_MCP_TOOL_NAMES.COLLAB_SEND,
  MEMORY_MCP_TOOL_NAMES.COLLAB_SESSION_HISTORY,
  MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_LIST,
  MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_ADD,
  MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_REMOVE,
  MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_SEND,
  MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_VOTE,
  MEMORY_MCP_TOOL_NAMES.ADVISORY_COUNCIL_MANAGE,
]);

/** Whether a tool is available to a node of the given role. */
export function isToolAvailableForRole(name: MemoryMcpToolName, role: NodeRole): boolean {
  if (role === NODE_ROLE.CONTROLLED && FULL_ONLY_MCP_TOOLS.has(name)) return false;
  return true;
}

/** The advertised tool-name list for a node of the given role (controlled excludes FULL-only tools). */
export function advertisedMcpToolNames(role: NodeRole): readonly MemoryMcpToolName[] {
  return MEMORY_MCP_TOOL_NAME_LIST.filter((name) => isToolAvailableForRole(name, role));
}

/**
 * The pair tools through which Brain acts on a pair (decide, continue, re-brief
 * it). Read-only tools (`pair_get`, `pair_list`, `pair_task_get`) are not here:
 * looking at a pair is not deciding it.
 */
export const PAIR_BRAIN_ACTION_TOOL_NAMES: readonly string[] = [
  MEMORY_MCP_TOOL_NAMES.PAIR_DISPATCH,
  MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE,
  MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE,
  MEMORY_MCP_TOOL_NAMES.PAIR_RESUME,
  MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN,
  MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND,
  MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE,
  MEMORY_MCP_TOOL_NAMES.PAIR_TASK_CHECK,
  MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_RECORD,
];

export const MEMORY_MCP_CAPS = {
  SEARCH_MEMORY_DEFAULT_LIMIT: 20,
  SEARCH_MEMORY_MAX_LIMIT: 100,
  LIST_MEMORY_SUMMARIES_DEFAULT_LIMIT: 20,
  LIST_MEMORY_SUMMARIES_MAX_LIMIT: 100,
  OBSERVATION_CONTENT_MAX_BYTES: 16 * 1024,
  OBSERVATION_TAGS_MAX_COUNT: 8,
  OBSERVATION_TAG_MAX_CHARS: 64,
  PREFERENCE_MAX_BYTES,
  SEND_MESSAGE_IDEMPOTENCY_WINDOW_MS: 5_000,
  SEND_MESSAGE_MAX_BYTES: 64 * 1024,
  SEND_FILES_MAX_COUNT: 32,
  SEND_FILE_PATH_MAX_CHARS: 512,
  CRON_MIN_INTERVAL_MINUTES: 5,
  CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES: 20,
  CRON_SHORT_INTERVAL_REASON_MAX_CHARS: 500,
  CRON_EXPIRES_AT_MAX_DAYS: 90,
  CRON_LIST_MAX_LIMIT: 100,
} as const;

/** Local daemon ingress used by the stdio MCP child for exact-session restart. */
export const MEMORY_MCP_SESSION_RESTART_HOOK_PATH = '/session/restart' as const;
export const MEMORY_MCP_SESSION_RESTART_BATCH_HOOK_PATH = '/session/restart-batch' as const;
/** Local daemon ingress for `session_close`; the daemon, not the MCP child, enforces who may close what. */
export const MEMORY_MCP_SESSION_CLOSE_HOOK_PATH = '/session/close' as const;
/** Local daemon ingress for the model tools (list / switch by exact session name). */
export const MEMORY_MCP_SESSION_MODEL_LIST_HOOK_PATH = '/session/models' as const;
export const MEMORY_MCP_SESSION_MODEL_SET_HOOK_PATH = '/session/model' as const;
/** Local daemon ingress for `session_rename` (sub-session or main session display label). */
export const MEMORY_MCP_SESSION_RENAME_HOOK_PATH = '/session/rename' as const;
export { MEMORY_MCP_SESSION_PIN_HOOK_PATH } from './subsession-pin.js';
/** Local daemon ingress for `session_create` (launch a new main session, Brain-only). */
export const MEMORY_MCP_SESSION_CREATE_HOOK_PATH = '/session/create' as const;

export const MEMORY_MCP_DISABLED_FLAGS = {
  MEMORY_SURFACE: MCP_FEATURE_FLAGS_BY_NAME.memorySurface,
  QUICK_SEARCH: MEMORY_FEATURE_FLAGS_BY_NAME.quickSearch,
  OBSERVATION_STORE: MEMORY_FEATURE_FLAGS_BY_NAME.observationStore,
  PREFERENCES: MEMORY_FEATURE_FLAGS_BY_NAME.preferences,
  SEND_DISPATCH: MCP_FEATURE_FLAGS_BY_NAME.sendDispatch,
  CRON_READ: MCP_FEATURE_FLAGS_BY_NAME.cronRead,
  CRON_WRITE: MCP_FEATURE_FLAGS_BY_NAME.cronWrite,
} as const;

export type MemoryMcpDisabledFlag = (typeof MEMORY_MCP_DISABLED_FLAGS)[keyof typeof MEMORY_MCP_DISABLED_FLAGS];

export const MEMORY_MCP_FORBIDDEN_ARG_NAMES = [
  'userId',
  'namespace',
  'projectId',
  'canonicalRepoId',
  'workspaceId',
  'orgId',
  'path',
  'actorId',
  'fingerprint',
  'state',
  'origin',
  'scope',
  'serverId',
  'sessionName',
  'projectRoot',
  MEMORY_MCP_SOURCE_FIELDS.SOURCE_SESSION_NAME,
  MEMORY_MCP_SOURCE_FIELDS.SOURCE_PROJECT_NAME,
  MEMORY_MCP_SOURCE_FIELDS.SOURCE_SERVER_ID,
  'token',
] as const;

export type MemoryMcpForbiddenArgName = (typeof MEMORY_MCP_FORBIDDEN_ARG_NAMES)[number];

const FORBIDDEN_ARG_SET: ReadonlySet<string> = new Set(MEMORY_MCP_FORBIDDEN_ARG_NAMES);

type JsonSchema = {
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly items?: JsonSchema;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema;
  readonly enum?: readonly unknown[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly default?: unknown;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly maxItems?: number;
  readonly minItems?: number;
  readonly anyOf?: readonly JsonSchema[];
};

export interface MemoryMcpToolContract {
  name: MemoryMcpToolName;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
}

const stringSchema = (description: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({
  type: 'string',
  description,
  ...extra,
});

const numberSchema = (description: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({
  type: 'number',
  description,
  ...extra,
});

const booleanSchema = (description: string): JsonSchema => ({
  type: 'boolean',
  description,
});

const objectSchema = (
  properties: Readonly<Record<string, JsonSchema>>,
  required: readonly string[] = [],
): JsonSchema => ({
  type: 'object',
  additionalProperties: false,
  required,
  properties,
});

const statusSchema = objectSchema({
  status: stringSchema('Machine status for the tool result.'),
});

const MACHINE_TARGET_PARAM_DESC = 'Canonical nodeId, complete ^^(nodeId) marker, or legacy ref_name (compat-only).';
const SHORT_INTERVAL_REASON_DESC = `Required when cronExpr interval <${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m: reason reactive wakeups or >=${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m cannot work.`;
const IDEMPOTENCY_KEY_DESC = 'Stable retry key.';

const SEND_MESSAGE_INPUT_SCHEMA = objectSchema({
  target: stringSchema('Exact target session; omit only with task.autoProvision=true and idempotencyKey.'),
  message: stringSchema(`Request text (<= ${MEMORY_MCP_CAPS.SEND_MESSAGE_MAX_BYTES} UTF-8 bytes), stating role and expected output.`),
  emergency: booleanSchema('When true, force-stops busy targets without in-flight turn append before delivery.'),
  deliveryMode: {
    type: 'string',
    enum: [...Object.values(MEMORY_MCP_SEND_DELIVERY_MODES)],
    description: 'append (default) or explicit queue FIFO (never inserts into the active turn).',
  },
  files: {
    type: 'array',
    description: `Optional project-root file path references (<= ${MEMORY_MCP_CAPS.SEND_FILES_MAX_COUNT}; not read or transferred by MCP).`,
    items: stringSchema(`Relative or in-root path (<= ${MEMORY_MCP_CAPS.SEND_FILE_PATH_MAX_CHARS} chars).`),
    maxItems: MEMORY_MCP_CAPS.SEND_FILES_MAX_COUNT,
  },
  reply: booleanSchema('Request correlated append-only replies delivered via active-turn wakeup; do not poll.'),
  command: booleanSchema(SEND_COMMAND_DESCRIPTION),
  task: {
    ...objectSchema({
      taskId: stringSchema('Existing visible task id to append (missing/inaccessible never creates work).'),
      assignmentId: stringSchema('Existing implementer assignment id.'),
      topLevelTaskId: stringSchema('Optional top-level task id.'),
      sliceId: stringSchema('Optional slice id.'),
      classification: { type: 'string', enum: [...SUPERVISION_TASK_CLASSIFICATIONS], description: 'Task classification.' },
      objective: stringSchema('Task objective/title.'),
      acceptance: { type: 'array', items: stringSchema('Acceptance item.'), description: 'Acceptance criteria.' },
      ownedFiles: { description: 'Optional attribution paths (record-only, not an ACL).' },
      sharedFiles: { type: 'array', items: stringSchema('Repo-relative path.'), description: 'Shared files.' },
      dependencies: { type: 'array', items: stringSchema('Task id.'), description: 'Dependencies.' },
      integrationOwner: stringSchema('Integration owner assignment/session.'),
      baseRevision: stringSchema('Base revision.'),
      currentRevision: stringSchema('Current revision.'),
      auditAttemptId: stringSchema('Audit attempt id.'),
      auditRevision: stringSchema('Audit revision.'),
      auditPolicy: {
        type: 'string',
        enum: [...SUPERVISION_TASK_AUDIT_POLICIES],
        description: 'Brain-owned auto-audit policy; omit to inherit.',
      },
      executionPool: { type: 'string', enum: ['primary', 'economy'], description: 'Execution pool.' },
      autoProvision: { type: 'boolean', description: 'When true (no target), always create a NEW sub-session (idempotent by idempotencyKey while open; stays open until session_close). Type: requestedExecutionType, else pool first executor, else same-family secondary model.' },
      requestedExecutionType: objectSchema({
        capabilityId: stringSchema('Capability id.'),
        agentType: stringSchema('SDK agent type.'),
        providerFamily: stringSchema('Provider family.'),
        runtimeType: { type: 'string', enum: ['process', 'transport'] },
        model: stringSchema('Selected model.'),
        ccPresetId: stringSchema('Optional Claude Code preset id.', { minLength: 1 }),
      }, [...SUPERVISION_EXECUTION_CONFIG_REQUIRED_FIELDS]),
    }),
    description: 'Optional supervision task metadata; returns taskId and assignmentId.',
  },
  identity: {
    ...objectSchema({
      content: stringSchema('Inline session Agent identity contract.'),
      filePath: stringSchema('Local identity file path (project-relative, or absolute for session scope).', { maxLength: SESSION_IDENTITY_SOURCE_FILE_MAX_CHARS }),
    }),
    anyOf: [{ required: ['content'] }, { required: ['filePath'] }],
    description: 'Startup identity for autoProvision (one of content/filePath; different content never reuses a session).',
  },
  audit: {
    ...objectSchema({
      kind: {
        type: 'string',
        enum: [AGENT_DELEGATION_PURPOSES.SUPERVISION_AUDIT],
        description: 'Supervision-audit purpose only.',
      },
      attemptId: stringSchema('Supervision audit attempt id.'),
      auditedSessionName: stringSchema('Audited session name.'),
      strictCrossVendor: booleanSchema('Forbid same-family fallback.'),
    }, ['kind', 'attemptId', 'auditedSessionName']),
    description: 'automatic-supervision metadata (requires reply=true, exact target, no broadcast/clone).',
  },
  broadcast: booleanSchema('Send to all siblings in project (only when asked for every/all sessions).'),
  force: booleanSchema(CROSS_PROJECT_FORCE_DESCRIPTION),
  idempotencyKey: stringSchema(`Retry key (${MEMORY_MCP_CAPS.SEND_MESSAGE_IDEMPOTENCY_WINDOW_MS} ms dedup window).`),
  clone: {
    ...objectSchema({
      kind: { type: 'string', enum: [EXECUTION_CLONE_KIND], description: 'Execution clone kind.' },
      ephemeral: booleanSchema('Must be true.'),
      parentRunId: stringSchema('Parent run id.'),
      parentStage: { type: 'string', enum: [...EXECUTION_CLONE_PARENT_STAGES], description: 'Parent execution stage.' },
    }, ['kind', 'ephemeral', 'parentRunId', 'parentStage']),
    description: 'Route to a fresh ephemeral clone of target; returns clone.target (no broadcast).',
  },
}, ['message']);

const CRON_PRECHECK_GUIDE = 'Script-first default for deterministic/structured tasks (checks, sync, cleanup, API, or `imcodes exec <nodeId> -- <cmd>`, `machines|file|port-forward|rcu`; Py `from imcodes import Imcodes`/TS `imcodes/sdk` (`$IMCODES_TS_SDK`)): no triggerOn match skips AI (0 tokens); non-zero exit, timeout, or output rule wakes AI. {script,cwd?,timeoutMs?:1000..900000(60000),asyncCallback?,callbackTimeoutMs?:60000..86400000(7200000),triggerOn:{nonZeroExit?:true,exitCodes?,timeout?:true,nonEmptyOutput?:false,outputContains?,outputRegex?}}. Tokens: {{exitCode}},{{stdout}},{{stderr}},{{matchedRules}},{{logFile}}(512KB). asyncCallback: POSTs result to $IMCODES_CRON_CALLBACK_URL (Bearer $IMCODES_CRON_CALLBACK_TOKEN). Owner-only.';

const CRON_PRECHECK_INPUT_SCHEMA = objectSchema({
  script: stringSchema('Local shell (POSIX /bin/sh -lc) or PowerShell check command (owner-only).'),
  cwd: stringSchema('Optional working directory.'),
  timeoutMs: numberSchema(`Timeout ms (${CRON_PRECHECK_DEFAULTS.MIN_TIMEOUT_MS}..${CRON_PRECHECK_DEFAULTS.MAX_TIMEOUT_MS}, default ${CRON_PRECHECK_DEFAULTS.TIMEOUT_MS} = 60s, max 15m).`),
  asyncCallback: booleanSchema('When true, launcher starts async job & exits 0; job later POSTs JSON {exitCode,timedOut,durationMs,stdout,stderr} to $IMCODES_CRON_CALLBACK_URL with Bearer $IMCODES_CRON_CALLBACK_TOKEN.'),
  callbackTimeoutMs: numberSchema(`Async callback wait ms (${CRON_PRECHECK_DEFAULTS.MIN_CALLBACK_TIMEOUT_MS}..${CRON_PRECHECK_DEFAULTS.MAX_CALLBACK_TIMEOUT_MS}, default ${CRON_PRECHECK_DEFAULTS.CALLBACK_TIMEOUT_MS} = 2h).`),
  triggerOn: objectSchema({
    nonZeroExit: booleanSchema('Trigger when exitCode != 0 (default true).'),
    exitCodes: { type: 'array', items: numberSchema('Exit code -255..255'), description: 'Trigger on specific exit codes.' },
    timeout: booleanSchema('Trigger on timeout (default true).'),
    nonEmptyOutput: booleanSchema('Trigger when trimmed stdout+stderr is non-empty (default false).'),
    outputContains: { type: 'array', items: stringSchema('Substring'), description: 'Trigger if stdout+stderr contains any substring.' },
    outputRegex: stringSchema('Trigger if stdout+stderr matches JS regex (<=500 chars).'),
  }),
}, ['script', 'triggerOn']);

export const MEMORY_MCP_TOOL_CONTRACTS: Readonly<Record<MemoryMcpToolName, MemoryMcpToolContract>> = {
  [MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY]: {
    name: MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY,
    description: 'Search memory by text. Hits carry typed sourceLookup; use those fields for source expansion.',
    inputSchema: objectSchema({
      query: stringSchema('Text query (no embeddings/vectors/identity fields).'),
      limit: numberSchema(`Max hits (default ${MEMORY_MCP_CAPS.SEARCH_MEMORY_DEFAULT_LIMIT}, max ${MEMORY_MCP_CAPS.SEARCH_MEMORY_MAX_LIMIT}).`, { minimum: 1, maximum: MEMORY_MCP_CAPS.SEARCH_MEMORY_MAX_LIMIT }),
      sources: { type: 'array', items: { type: 'string', enum: [...SEARCH_MEMORY_SOURCE_LIST] }, maxItems: 3 },
      includeKnowledge: { type: 'boolean' },
    }, ['query']),
    outputSchema: objectSchema({
      status: stringSchema('ok, disabled, or error.'),
      reason: stringSchema('Reason when empty due to scoping, policy, or availability.'),
      items: { type: 'array', description: 'Same-namespace hits with ref and sourceLookup (logical tool, kind, projectionId/observationId); call using exact tool name from current list.', items: { type: 'object', additionalProperties: true } },
    }),
  },
  [MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES]: {
    name: MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES,
    description: 'List recent memory summaries with ref and sourceLookup.',
    inputSchema: objectSchema({
      projectionClass: { type: 'string', enum: ['recent_summary', 'durable_memory_candidate'], description: 'Memory class; defaults to recent_summary.' },
      limit: numberSchema(`Max summaries (default ${MEMORY_MCP_CAPS.LIST_MEMORY_SUMMARIES_DEFAULT_LIMIT}, max ${MEMORY_MCP_CAPS.LIST_MEMORY_SUMMARIES_MAX_LIMIT}).`, { minimum: 1, maximum: MEMORY_MCP_CAPS.LIST_MEMORY_SUMMARIES_MAX_LIMIT }),
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok, disabled, or error.'),
      reason: stringSchema('Reason when empty due to scoping, policy, or availability.'),
      items: { type: 'array', description: 'Processed memory summaries with ref and sourceLookup.', items: { type: 'object', additionalProperties: true } },
    }),
  },
  [MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES]: {
    name: MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
    description: 'Expand projection id, observation id, or compact ref. Empty=[]. ambiguousRef: empty sources, up to four candidates, candidateCount/truncated (not no memory); pick id.',
    inputSchema: objectSchema({
      projectionId: stringSchema('Projection id from memory-search result.'),
      observationId: stringSchema('Observation id from memory-search result.'),
      ref: stringSchema('Compact ref from startup memory or search (obs:… or proj:…).'),
      kind: { type: 'string', enum: ['projection', 'observation'], description: 'Lookup kind from sourceLookup; match supplied id.' },
    }),
    outputSchema: objectSchema({
      projectionId: stringSchema('Expanded projection id.'),
      observationId: stringSchema('Expanded observation id.'),
      sources: { type: 'array', description: 'Visible source snippets.', items: { type: 'object', additionalProperties: true } },
      projectionSource: { type: 'object', description: 'Processed projection summary snippet when available.', additionalProperties: true },
      status: stringSchema('Result status.'),
      ref: stringSchema('Expanded compact ref.'),
      sourceEventCount: { type: 'number', description: 'Backing source event count.' },
      partial: { type: 'boolean', description: 'True when some source events were omitted.' },
      originServerId: stringSchema('Owning server id when fetched remotely.'),
      ambiguousRef: { type: 'boolean', description: 'True when ref matches multiple records (check candidates).' },
      candidateCount: { type: 'number', description: 'Total records matching ambiguousRef.' },
      truncated: { type: 'boolean', description: 'True when candidates were capped below candidateCount.' },
      candidates: { type: 'array', description: 'Up to four matching records with own id and sources.', items: { type: 'object', additionalProperties: true } },
    }),
  },
  [MEMORY_MCP_TOOL_NAMES.ARCHIVE_MEMORY]: {
    name: MEMORY_MCP_TOOL_NAMES.ARCHIVE_MEMORY,
    description: 'Archive projection so recall/startup omit it (id or proj: ref).',
    inputSchema: objectSchema({
      projectionId: stringSchema('Projection id to archive.'),
      ref: stringSchema('Compact proj: ref (do not combine with projectionId).'),
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.RESTORE_MEMORY]: {
    name: MEMORY_MCP_TOOL_NAMES.RESTORE_MEMORY,
    description: 'Restore archived projection (id or proj: ref).',
    inputSchema: objectSchema({
      projectionId: stringSchema('Projection id to restore.'),
      ref: stringSchema('Compact proj: ref (do not combine with projectionId).'),
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.DELETE_MEMORY]: {
    name: MEMORY_MCP_TOOL_NAMES.DELETE_MEMORY,
    description: 'Permanently delete projection/observation (id or proj:/obs: ref); syncs.',
    inputSchema: objectSchema({
      projectionId: stringSchema('Projection id to delete.'),
      observationId: stringSchema('Observation id to delete.'),
      ref: stringSchema('Compact proj:/obs: ref (do not combine with ids).'),
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.UPDATE_MEMORY]: {
    name: MEMORY_MCP_TOOL_NAMES.UPDATE_MEMORY,
    description: 'Edit projection/observation summary/text.',
    inputSchema: objectSchema({
      projectionId: stringSchema('Projection id to update.'),
      observationId: stringSchema('Observation id to update.'),
      ref: stringSchema('Compact proj:/obs: ref (do not combine with ids).'),
      text: stringSchema('Non-empty replacement text.'),
    }, ['text']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.MEMORY_FEEDBACK]: {
    name: MEMORY_MCP_TOOL_NAMES.MEMORY_FEEDBACK,
    description: 'Rate projection (not_relevant archives; relevant boosts).',
    inputSchema: objectSchema({
      projectionId: stringSchema('Projection id.'),
      ref: stringSchema('Compact proj: ref (do not combine with projectionId).'),
      feedback: { type: 'string', enum: ['not_relevant', 'relevant'], description: 'not_relevant archives; relevant strengthens ranking.' },
      reason: stringSchema('Optional short reason.'),
    }, ['feedback']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION]: {
    name: MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION,
    description: 'Save durable observation across sessions (replacesRef deletes atomically).',
    inputSchema: objectSchema({
      content: stringSchema(`Observation text (<= ${MEMORY_MCP_CAPS.OBSERVATION_CONTENT_MAX_BYTES} UTF-8 bytes).`),
      tags: { type: 'array', description: `Up to ${MEMORY_MCP_CAPS.OBSERVATION_TAGS_MAX_COUNT} tags (<= ${MEMORY_MCP_CAPS.OBSERVATION_TAG_MAX_CHARS} chars each).`, items: stringSchema('Tag label.', { maxLength: MEMORY_MCP_CAPS.OBSERVATION_TAG_MAX_CHARS }), maxItems: MEMORY_MCP_CAPS.OBSERVATION_TAGS_MAX_COUNT },
      turnId: stringSchema('Optional source turn/event id.'),
      idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
      replacesRef: stringSchema('Optional obs:/proj: ref to atomically replace.'),
      targetScope: { type: 'string', enum: ['user_private', 'personal', 'project_shared', 'workspace_shared', 'org_shared'], description: 'Target scope (default user_private).' },
    }, ['content']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE]: {
    name: MEMORY_MCP_TOOL_NAMES.SAVE_PREFERENCE,
    description: 'Append/dedup preference to project identity; global: session_identity_set(user).',
    inputSchema: objectSchema({
      text: stringSchema(`Preference text (<= ${MEMORY_MCP_CAPS.PREFERENCE_MAX_BYTES} UTF-8 bytes).`),
      idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
    }, ['text']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_GET]: {
    name: MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_GET,
    description: 'Get project auto memory injection state (default true; Skills unaffected).',
    inputSchema: objectSchema({}),
    outputSchema: objectSchema({
      status: stringSchema('ok or error.'),
      enabled: { type: 'boolean', description: 'Current project auto-injection state.' },
    }),
  },
  [MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_SET]: {
    name: MEMORY_MCP_TOOL_NAMES.MEMORY_INJECTION_SET,
    description: 'Brain-only: toggle project auto memory injection (Skills unaffected).',
    inputSchema: objectSchema({
      enabled: { type: 'boolean', description: 'true to enable (default), false to disable.' },
    }, ['enabled']),
    outputSchema: objectSchema({
      status: stringSchema('ok or error.'),
      enabled: { type: 'boolean', description: 'Effective state.' },
    }),
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_GET]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_GET,
    description: 'Read user/project/pair/session identity.',
    inputSchema: objectSchema({
      target: stringSchema('Exact session name or taskId; omit for current.'),
      taskId: stringSchema('Optional taskId for pair lookup.'),
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET,
    description: 'Overwrite identity (user/project: Brain; pair: exec/aud/Brain). No append: use addRules, or dedup & drop conflicts without over-compressing or losing core meaning; get once if hidden/localOverride.',
    inputSchema: objectSchema({
      identityScope: { type: 'string', enum: [...SESSION_IDENTITY_SCOPE_LIST], description: SESSION_IDENTITY_SCOPE_PARAM_DESCRIPTION },
      target: stringSchema('Exact session name or taskId; omit for current.'),
      taskId: stringSchema('Optional taskId for pair scope.'),
      content: stringSchema(`Inline identity: user scope up to ${SESSION_IDENTITY_USER_MAX_CHARS.toLocaleString('en-US')} characters, project up to ${SESSION_IDENTITY_PROJECT_MAX_CHARS.toLocaleString('en-US')}, pair up to ${SESSION_IDENTITY_PAIR_MAX_CHARS.toLocaleString('en-US')}, session up to ${SESSION_IDENTITY_SESSION_MAX_CHARS.toLocaleString('en-US')} characters.`),
      filePath: stringSchema('Identity file path.'),
      addRules: { type: 'array', minItems: 1, maxItems: 50, items: stringSchema('Rule.'), description: 'Lossless append.' },
      expectedContentHash: stringSchema('SHA-256 hash.'),
      mode: { type: 'string', enum: ['merge', 'compress'], description: 'merge|compress (<=30% loss).' },
      changeSummary: stringSchema('Optional summary.'),
      changeReason: stringSchema('Why changing.'),
      keptSummary: stringSchema('Kept/condensed rules.'),
      removedSummary: stringSchema('Removed rules or "none".'),
      expectedRevision: numberSchema('Compat field.', { minimum: 0 }),
      all: { type: 'boolean', description: SESSION_IDENTITY_SET_ALL_PARAM_DESCRIPTION },
      localOverride: { type: 'boolean', description: 'Project scope only: store locally without syncing.' },
    }, ['identityScope']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_CLEAR,
    description: 'Clear identity (non-empty user/project/session needs expectedContentHash + clearReason + previousContentReview).',
    inputSchema: objectSchema({
      identityScope: { type: 'string', enum: [...SESSION_IDENTITY_SCOPE_LIST], description: 'user, project, pair, or session.' },
      target: stringSchema('Exact session name or taskId; omit for current.'),
      taskId: stringSchema('Optional taskId for pair scope.'),
      expectedContentHash: stringSchema('SHA-256 hash.'),
      clearReason: stringSchema('Why clearing.'),
      previousContentReview: stringSchema('Key points cleared.'),
      expectedRevision: numberSchema('Compat field.', { minimum: 0 }),
      all: { type: 'boolean', description: 'Refresh affected sessions.' },
      localOverride: { type: 'boolean', description: 'Project scope only: clear only this machine override.' },
    }, ['identityScope']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_REFRESH,
    description: 'Refresh identity online (Brain all/targets fan-out).',
    inputSchema: objectSchema({
      target: stringSchema('Exact session name; omit for current.'),
      all: { type: 'boolean', description: 'Brain-only: refresh all project sessions.' },
      targets: { type: 'array', maxItems: 50, items: stringSchema('Exact session name.'), description: 'Brain-only: sessions to refresh.' },
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_LIST]: {
    name: MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_LIST,
    description: 'List authorized verification machines.',
    inputSchema: objectSchema({
      includeDisabled: { type: 'boolean', description: 'Include disabled records.' },
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_SET]: {
    name: MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_SET,
    description: 'Set verification machine (nodeId or SSH aliasId; never uploads credentials).',
    inputSchema: objectSchema({
      id: stringSchema('32-hex verificationMachineId (omit when creating).'),
      verificationScope: { type: 'string', enum: [...VERIFICATION_MACHINE_SCOPE_LIST] },
      alias: stringSchema('Human-readable alias.'),
      kind: { type: 'string', enum: [...VERIFICATION_MACHINE_KIND_LIST] },
      target: stringSchema('Controlled nodeId or SSH aliasId.'),
      enabled: { type: 'boolean' },
      expectedRevision: numberSchema('Optimistic revision.', { minimum: 0 }),
    }, ['verificationScope', 'alias', 'kind', 'target']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_REMOVE]: {
    name: MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_REMOVE,
    description: 'Remove verification machine by id.',
    inputSchema: objectSchema({
      id: stringSchema('32-hex verificationMachineId.'),
      expectedRevision: numberSchema('Optimistic revision.', { minimum: 0 }),
    }, ['id']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_VERIFY]: {
    name: MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_VERIFY,
    description: 'Verify machine (node access/exec; SSH checks aliasId presence, not connectivity).',
    inputSchema: objectSchema({ id: stringSchema('32-hex verificationMachineId.') }, ['id']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.PEER_AUDIT_REPLY]: {
    name: MEMORY_MCP_TOOL_NAMES.PEER_AUDIT_REPLY,
    description: 'Audit receipt (not task pairs); binds session/task/assignment/attempt/revision.',
    inputSchema: objectSchema({
      taskId: stringSchema('Task id.'),
      assignmentId: stringSchema('Auditor assignment id.'),
      attemptId: stringSchema('Attempt id.'),
      revision: stringSchema('Audited revision.'),
      receiptKind: { type: 'string', enum: ['progress', 'final'], description: 'progress or final verdict.' },
      verdict: { type: 'string', enum: ['PASS', 'REWORK'], description: 'Required on final.' },
      findings: stringSchema(`Findings (<= ${PEER_AUDIT_FINDINGS_BYTES} UTF-8 bytes).`),
      validations: {
        type: 'array',
        maxItems: PEER_AUDIT_VALIDATION_COUNT,
        description: 'Validation evidence (PASS needs >=1 passed or all unavailable).',
        items: objectSchema({
          kind: { type: 'string', enum: [...PEER_AUDIT_VALIDATION_KINDS] },
          label: stringSchema(`Label (<= ${PEER_AUDIT_VALIDATION_ITEM_BYTES} bytes).`),
          outcome: { type: 'string', enum: [...PEER_AUDIT_VALIDATION_OUTCOMES] },
          summary: stringSchema(`Outcome summary (<= ${PEER_AUDIT_VALIDATION_ITEM_BYTES} bytes).`),
        }, ['kind', 'label', 'outcome', 'summary']),
      },
    }, ['taskId', 'assignmentId', 'attemptId', 'revision', 'receiptKind', 'findings', 'validations']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.DELEGATION_REPLY]: {
    name: MEMORY_MCP_TOOL_NAMES.DELEGATION_REPLY,
    description: 'Submit session-authenticated append-only delegation reply.',
    inputSchema: objectSchema({
      delegationId: stringSchema('Delegation id from brief.'),
      result: stringSchema(`Reply text (<= ${AGENT_DELEGATION_REPLY_RESULT_BYTES} UTF-8 bytes).`),
    }, ['delegationId', 'result']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS]: {
    name: MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS,
    description: 'List siblings (current caller session and stopped sessions are excluded; if this returns no items, none match).',
    inputSchema: objectSchema({
      query: stringSchema('Case-insensitive filter over label, name, agentType, or model (e.g. "cc", "codex").'),
      limit: numberSchema('Max targets.'),
      executionPool: {
        type: 'string',
        enum: [...SUPERVISION_EXECUTION_POOL_KINDS],
        description: 'Pool filter (omit for all siblings).',
      },
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok, disabled, or error.'),
      reason: stringSchema('Machine-readable reason for disabled/error results.'),
      error: stringSchema('Sanitized error detail for error results.'),
      executionPoolsState: {
        type: 'string',
        enum: ['configured', 'legacy_unconfigured'],
        description: 'Caller execution-pool configuration state on an ok result.',
      },
      appliedExecutionPool: {
        type: 'string',
        enum: [...SUPERVISION_EXECUTION_POOL_KINDS],
        description: 'Echoed only when the caller requested an executionPool filter.',
      },
      supervisionMode: {
        type: 'string',
        enum: [...SUPERVISION_MODES],
        description: "Project's supervision mode, from its Brain session.",
      },
      autoAudit: {
        type: 'boolean',
        description: 'True when supervisionMode is supervised_audit.',
      },
      items: {
        type: 'array',
        description: 'Scoped target projections after optional pool, query, and limit filtering.',
        items: objectSchema({
          target: stringSchema('Exact target accepted by send_message.'),
          label: { type: ['string', 'null'], description: 'Human display label when present.' },
          sessionName: stringSchema('Canonical target session name.'),
          role: stringSchema('Observed session role.'),
          agentType: stringSchema('Observed runtime agent type.'),
          model: stringSchema('Effective model when known.'),
          status: stringSchema('Observed session runtime state.'),
          lastActiveAt: numberSchema('Last observed session activity timestamp.'),
          lastMessageAt: numberSchema('Latest participant-authored message timestamp, when observed.'),
          lastToolCallAt: numberSchema('Latest provider tool-call timestamp, when observed.'),
          openPairs: {
            type: 'array',
            description: 'Open task-pair memberships for this session, including role and current status.',
            items: objectSchema({
              taskId: stringSchema('Open pair task id.'),
              role: { type: 'string', enum: ['brain', 'executor', 'auditor'] },
              status: stringSchema('Current pair status.'),
              round: numberSchema('Current audit round.'),
              title: stringSchema('Pair title when present.'),
            }, ['taskId', 'role', 'status', 'round']),
          },
          inOpenPair: booleanSchema('In open pair.'),
          pinned: booleanSchema('Pinned (excluded from Task Pairs).'),
          providerFamily: stringSchema('Observed provider family used by audit/task policy.'),
          availability: stringSchema('Authoritative delegation availability.'),
          eligiblePools: {
            type: 'array',
            items: { type: 'string', enum: [...SUPERVISION_EXECUTION_POOL_KINDS] },
            description: 'Configured pools whose canonical identity constraints match this target. Absent for legacy-unconfigured callers.',
          },
          poolRole: {
            type: ['string', 'null'],
            enum: ['executor', 'auditor', 'both', null],
            description: 'Pool role.',
          },
          poolRoles: {
            type: 'object',
            description: 'Role per pool.',
            additionalProperties: { type: 'string', enum: ['executor', 'auditor', 'both'] },
          },
          dispatchMode: {
            type: 'string',
            enum: ['new_work', 'queue_only', 'unavailable'],
            description: 'New-work disposition derived from availability.',
          },
          defaultExecution: {
            type: 'string',
            enum: [SUPERVISION_NO_POOL_DEFAULT_EXECUTION],
            description: 'No-pool default candidate (same family, secondary tier).',
          },
          limitGroup: stringSchema('Provider quota group shared by sibling sessions.'),
          replyCapable: booleanSchema('Whether the runtime supports structured replies.'),
        }),
      },
    }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_LIST]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_LIST,
    description: 'List task pairs.',
    inputSchema: objectSchema({
      includeFinished: booleanSchema('Include finished.'),
      includeBrief: booleanSchema('Include brief.'),
      limit: numberSchema('Max pairs.'),
    }),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), pairs: { type: 'array', items: { type: 'object' } } }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_GET]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_GET,
    description: 'Get task pair, verdict, events.',
    inputSchema: objectSchema({ taskId: stringSchema('Task id.'), includeBrief: booleanSchema('Include brief.'), eventLimit: numberSchema('Max events.') }, ['taskId']),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), pair: { type: 'object' } }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_HISTORY,
    description: 'Brain-only: read bounded text, calls, or summary history for a task pair (auditor=none reports missing).',
    inputSchema: objectSchema({
      taskId: stringSchema('Task id.'),
      role: { type: 'string', enum: ['executor', 'auditor'], description: 'Role filter (omit for both).' },
      kind: { type: 'string', enum: ['text', 'tool', 'summary'], description: 'History kind (default text).' },
      limit: numberSchema('Items per participant (1..200).'),
    }, ['taskId']),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), taskId: stringSchema('Task id.'), kind: stringSchema('History kind.'), requested: numberSchema('Per-participant limit.'), participants: { type: 'array', items: { type: 'object' } } }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_RECORD]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_RECORD,
    description: 'Persist pair-round request or Brain decision (idempotent).',
    inputSchema: objectSchema({
      taskId: stringSchema('Task id.'),
      kind: { type: 'string', enum: ['request', 'decision'], description: 'request or Brain decision (default decision).' },
      round: numberSchema('Audit/decision round (>= 1).'),
      deliveryRound: { type: 'integer', minimum: 1, description: 'Delivery round (default current).' },
      question: { type: 'string', maxLength: 2000, description: 'Blocking question for task card.' },
      options: { type: 'array', maxItems: 8, items: objectSchema({ id: { type: 'string', minLength: 1, maxLength: 100 }, label: { type: 'string', minLength: 1, maxLength: 300 } }, ['id', 'label']), description: 'Selectable choices.' },
      recommendation: { type: 'string', maxLength: 2000, description: 'Recommended option and trade-off.' },
      requestId: stringSchema('Question id this ruling answers (does not resume/close).'),
      selectedOptionId: stringSchema('Selected option id.'),
      conclusion: stringSchema('Short conclusion.'),
      summary: stringSchema('Bounded decision summary (no full brief/logs).'),
      related: { type: 'array', maxItems: 20, items: stringSchema('Related task/artifact ref.') },
      idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
    }, ['taskId', 'round', 'conclusion', 'summary']),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), created: { type: 'boolean' }, decision: { type: 'object' } }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_HISTORY]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_DECISION_HISTORY,
    description: 'Brain-only: recent decisions for 1-2 pairs (newest first).',
    inputSchema: objectSchema({
      taskId: stringSchema('Task id.'),
      relatedTaskId: stringSchema('Optional second task id.'),
      taskIds: { type: 'array', minItems: 1, maxItems: 2, items: stringSchema('1-2 task ids.') },
      limit: numberSchema('Max records (20 for 1 task, 40 for 2).'),
    }, ['taskId']),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), decisions: { type: 'array', items: { type: 'object' } } }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_CREATE,
    description: 'Brain-only: triage and create pair (short UI title required; idempotent; pool/secondary IM.codes sub-sessions, auditor="none" skips audit).',
    inputSchema: objectSchema({
      taskId: stringSchema('Optional task id (derived from idempotencyKey if omitted).'),
      title: stringSchema('Short UI-locale title.', { minLength: 1 }),
      brief: stringSchema('Markdown brief: Goal, verified Proven files/logs, step-by-step Plan, checkable "- [ ][ ]" Acceptance + verification (required when audited), Boundaries.'),
      pairIdentity: stringSchema('Optional shared pair constraints.'),
      dependsOn: { type: 'array', maxItems: TASK_PAIR_MAX_DEPENDENCIES, items: { type: 'string', minLength: 1 }, description: 'Same-project tasks to await accepted done.' },
      executor: stringSchema('Exact executor.'),
      auditor: stringSchema('Exact auditor or "none". When audit mode is on (or user requests audit): default "none" only for bounded objective self-verifiable tasks (not irreversible/security/wide-regression regardless of size); mandatory single auditor pair for blind-spot/subjective/high-consequence work (formal docs, PPT, reports, compliance, key financial/stats data, complex eng; never split into 2 auditor="none" tasks). When off, defaults to "none" unless requested.'),
      executorModel: stringSchema('Explicit executor model.'),
      auditorModel: stringSchema('Explicit auditor model.'),
      createExecutor: objectSchema({ providerFamily: stringSchema('Provider family (default Brain).'), model: stringSchema('Model (default family secondary).') }),
      createAuditor: objectSchema({ providerFamily: stringSchema('Provider family (default Brain).'), model: stringSchema('Model (default family secondary).') }),
      executionPool: { type: 'string', enum: ['primary', 'economy'], description: 'Executor pool: "economy" for bounded low-risk tasks; default "primary".' },
      workspace: { type: 'string', enum: [...TASK_PAIR_WORKSPACE_REQUESTS], description: TASK_PAIR_WORKSPACE_PARAMETER_DESCRIPTION },
      baseCommit: stringSchema('Optional local commit SHA (7-40 hex) to base a new stacked git worktree on; must exist in the project repository.'),
      executionPoolHandled: booleanSchema('Pool check ran.'),
      idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
    }, ['title', 'brief']),
    outputSchema: objectSchema({
      status: stringSchema('ok or error.'),
      taskId: stringSchema('Created task id.'),
      state: stringSchema('Pair state.'),
      executionSelection: { type: 'object' },
      executionPoolRecommendation: { type: 'object' },
      deliveries: { type: 'array', items: { type: 'object' } },
    }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_DISPATCH]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_DISPATCH,
    description: 'Brain-only idempotent dispatch of queued pair.',
    inputSchema: objectSchema({
      taskId: stringSchema('Queued task id.', { minLength: 1 }),
      idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
    }, ['taskId']),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), taskId: stringSchema('Task id.'), state: stringSchema('Pair state.'), deliveries: { type: 'array', items: { type: 'object' } } }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE,
    description: 'Brain-only idempotent pair close (done accepts via force/accept, output/dest, or integration=dismiss; cancel ends). Brief/checklist edits use pair_task_update/pair_task_check (neither closes).',
    inputSchema: objectSchema({
      taskId: stringSchema('Task id.', { minLength: 1 }),
      action: { type: 'string', enum: [...MEMORY_MCP_PAIR_CLOSE_ACTIONS], description: 'Terminal action.' },
      force: booleanSchema('Accept an unaudited or held pair on done.'),
      accept: booleanSchema('Alias for force=true on done.'),
      output: stringSchema('Deliverable path inside pair workspace.'),
      dest: stringSchema('Destination path inside project.'),
      integration: stringSchema('integration=dismiss for an already-done pair.'),
      idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
    }, ['taskId', 'action']),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), taskId: stringSchema('Task id.'), state: stringSchema('Pair state.'), effect: stringSchema('Effect.'), idempotentReplay: booleanSchema('Replay flag.') }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_PAUSE,
    description: 'Pause pair; timed resume.',
    inputSchema: objectSchema({
      taskId: stringSchema('Pair id.'),
      mode: { type: 'string', enum: [...TASK_PAIR_PAUSE_MODES] },
      dependsOn: { type: 'array', maxItems: TASK_PAIR_MAX_DEPENDENCIES, items: { type: 'string', minLength: 1 }, description: 'Same-project dependency ids ([] clears).' },
      note: { type: 'string', maxLength: 2000, description: 'Reason.' },
      autoResumeSeconds: {
        type: 'integer',
        minimum: 0,
        maximum: TASK_PAIR_MAX_AUTO_RESUME_SECONDS,
        default: TASK_PAIR_AUTO_RESUME_SECONDS_DEFAULT,
        description: 'Manual pause auto-resume seconds (0=default/off; e.g. 180=180s).',
      },
    }, ['taskId']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_RESUME]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_RESUME,
    description: 'Brain: resume an open pair; dependencies and capacity still apply.',
    inputSchema: objectSchema({ taskId: stringSchema('Pair id.') }, ['taskId']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN,
    description: 'Brain-only idempotent REASSIGN. Rejects open-pair reuse; obeys pool roles.',
    inputSchema: objectSchema({
      taskId: stringSchema('Task id.', { minLength: 1 }),
      executor: stringSchema('Replacement executor.'),
      auditor: stringSchema('Replacement auditor or none.'),
      executorModel: stringSchema('Replacement executor model.'),
      auditorModel: stringSchema('Replacement auditor model.'),
      executionPool: { type: 'string', enum: ['primary', 'economy'], description: 'Replacement pool.' },
      idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
    }, ['taskId']),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), taskId: stringSchema('Task id.'), state: stringSchema('Pair state.'), effect: stringSchema('Effect.'), idempotentReplay: booleanSchema('Replay flag.') }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND,
    description: 'Brain-only NEXT_ROUND on passed pair (rejects terminal; optional base/note).',
    inputSchema: objectSchema({
      taskId: stringSchema('Passed task id.', { minLength: 1 }),
      base: stringSchema('Optional 7-64 hex base commit.'),
      note: stringSchema('Note for new round.'),
      idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
    }, ['taskId']),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), taskId: stringSchema('Task id.'), state: stringSchema('Pair state.'), effect: stringSchema('Effect.'), idempotentReplay: booleanSchema('Replay flag.') }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT,
    description: 'Auditor PASS/REWORK verdict for material-backed in_audit round (never substitutes for READY_FOR_AUDIT).',
    inputSchema: objectSchema({
      taskId: stringSchema('In-audit task id.', { minLength: 1 }),
      verdict: { type: 'string', enum: ['PASS', 'REWORK'], description: 'Audit verdict.' },
      blocking: stringSchema('Blocking severities, e.g. P0,P1.'),
      p0: numberSchema('P0 count.', { minimum: 0 }),
      p1: numberSchema('P1 count.', { minimum: 0 }),
      p2: numberSchema('P2 count.', { minimum: 0 }),
      p3: numberSchema('P3 count.', { minimum: 0 }),
      p4: numberSchema('P4 count.', { minimum: 0 }),
      idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
    }, ['taskId', 'verdict']),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), taskId: stringSchema('Task id.'), state: stringSchema('Pair state.'), effect: stringSchema('Effect.'), idempotentReplay: booleanSchema('Replay flag.'), judgement: stringSchema('Audit judgement.'), counts: { type: 'object', additionalProperties: { type: 'number' } } }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_SET_MAX_CONCURRENCY]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_SET_MAX_CONCURRENCY,
    description: 'Set Brain task-pair concurrency limit.',
    inputSchema: objectSchema({ maxConcurrency: numberSchema('Positive concurrency limit.') }, ['maxConcurrency']),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), maxConcurrency: numberSchema('Stored limit.') }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_GET_MAX_CONCURRENCY]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_GET_MAX_CONCURRENCY,
    description: 'Get Brain task-pair concurrency limit.',
    inputSchema: objectSchema({}),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), maxConcurrency: numberSchema('Stored limit.') }),
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_WORKSPACE_GC]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_WORKSPACE_GC,
    description: 'Brain-only cleanup of ended-pair workspaces (dryRun defaults true; skips dirty/unintegrated).',
    inputSchema: objectSchema({
      dryRun: booleanSchema('List only when true (default); false removes.'),
      minAgeHours: numberSchema('Min hours since ended (default 0).'),
      limit: numberSchema('Max pairs per call (default 50).'),
    }),
    outputSchema: objectSchema({ status: stringSchema('ok or error.'), dryRun: booleanSchema('Dry-run flag.'), entries: { type: 'array', items: { type: 'object' } } }),
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_TEXT_HISTORY]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_TEXT_HISTORY,
    description: 'Read same-tree text, summary, or call history (default current).',
    inputSchema: objectSchema({ sessionId: stringSchema('Exact session ID; omit for current.'), kind: { type: 'string', enum: [...SESSION_HISTORY_KINDS], description: 'text (default), summary, or tool.' }, limit: { type: 'integer', minimum: 1, maximum: SESSION_TEXT_HISTORY_MAX_LIMIT, description: `Default ${SESSION_TEXT_HISTORY_DEFAULT_LIMIT}.` } }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_RUNTIME_IDENTITY_GET]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_RUNTIME_IDENTITY_GET,
    description: 'Return bound caller runtime identity (model metadata is not authority).',
    inputSchema: objectSchema({}),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_RESTART]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_RESTART,
    description: 'Restart project session(s) without recreating (reset=true starts over).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      description: 'Target session or batch of targets.',
      properties: {
        target: stringSchema('Exact session name.'),
        reset: booleanSchema('True to start over; false/omit resumes.'),
        targets: { type: 'array', maxItems: 50, items: { type: 'object', additionalProperties: false, required: ['target'], properties: {
          target: stringSchema('Exact session name.'),
          reset: booleanSchema('True to start over; false/omit resumes.'),
          idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
        } } },
        idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
      },
      anyOf: [{ required: ['target'] }, { required: ['targets'] }],
    },
    outputSchema: objectSchema({
      status: stringSchema('Result status.'),
      target: stringSchema('Session name.'),
      reset: booleanSchema('Start-over flag.'),
      scheduled: booleanSchema('Accepted flag.'),
    }, ['status', 'target', 'reset', 'scheduled']),
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_CLOSE]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_CLOSE,
    description: 'Soft-close sub-session (reopenable; creator/Brain only; never Brain/main/clone/self). Refused if pair open, turn runs (unanswered questions count), or queued; Brain-only force discards those, never unread receipts. Idempotent.',
    inputSchema: objectSchema({
      target: stringSchema('Exact sub-session name.'),
      force: booleanSchema('Brain only: force close and discard open pair, running turn, or queued messages (never unread receipts).'),
      confirmUserCreated: booleanSchema('Brain only: required for user-created sessions.'),
    }, ['target']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_MODEL]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_MODEL,
    description: 'Get/switch session model and thinking (omit both to list choices).',
    inputSchema: objectSchema({
      target: stringSchema('Exact session name; default caller.'),
      model: stringSchema('Target model id; omit to keep.'),
      thinking: stringSchema('Target thinking level; omit to keep.', { enum: [...TRANSPORT_EFFORT_LEVELS] }),
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_RENAME]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_RENAME,
    description: 'Rename session display label without changing canonical deck_* id (local or remote; remote requires Brain; null/empty clears).',
    inputSchema: objectSchema({
      target: stringSchema('Exact session name; defaults to caller locally.'),
      label: { type: ['string', 'null'], description: 'Display label (max 128 chars, Unicode ok); null/empty clears.' },
      targetServer: stringSchema('Remote server name or id.'),
      targetServerId: stringSchema('Exact remote server id.'),
    }, ['label']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_PIN]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_PIN,
    description: 'Pin/unpin a sub-session (pinned excludes from Task Pairs, keeps normal chat). Brain: project sub-session; sub-session: self.',
    inputSchema: objectSchema({
      target: stringSchema('Exact sub-session name; defaults to caller.'),
      pinned: booleanSchema('True pins and excludes from Task Pairs; false unpins.'),
    }, ['pinned']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SESSION_CREATE]: {
    name: MEMORY_MCP_TOOL_NAMES.SESSION_CREATE,
    description: 'Create sub (kind="sub", pin=true, real session identity; project opt) or main deck_<project>_brain (project req). Prefer sub-sessions (pair_create/session_pin); main only for completely unrelated domain needing its own Brain + sub-sessions for complex work, or user request.',
    inputSchema: objectSchema({
      kind: stringSchema('main|sub.', { enum: ['main', 'sub'] }),
      project: stringSchema('Project.'),
      dir: stringSchema('Cwd.'),
      agentType: stringSchema('Agent.'),
      label: { type: ['string', 'null'], description: 'Label.' },
      model: stringSchema('Model.'),
      effort: stringSchema('Effort.', { enum: [...TRANSPORT_EFFORT_LEVELS] }),
      pin: booleanSchema('Sub pin.'),
      identity: stringSchema('Sub role identity.'),
      targetServer: stringSchema('Server.'),
      targetServerId: stringSchema('Server id.'),
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE]: {
    name: MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE,
    description: 'Send to exact send_list_targets target (Callers and labels are invalid targets). Inter-session sends append by default with durable FIFO fallback; queue is opt-in FIFO only; emergency=true force-stops non-append targets. Returns status.',
    inputSchema: SEND_MESSAGE_INPUT_SCHEMA,
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE]: {
    name: MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE,
    description: 'Collision-safe alias of send_message (identical schema/semantics).',
    inputSchema: SEND_MESSAGE_INPUT_SCHEMA,
    outputSchema: statusSchema,
  },

  [MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_TASK_GET,
    description: 'Read pair brief.',
    inputSchema: objectSchema({ taskId: stringSchema('Optional task id.') }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_TASK_UPDATE,
    description: 'Replace brief or set Brain title (never closes/advances pair).',
    inputSchema: objectSchema({ taskId: stringSchema('Optional task id.'), markdown: { type: 'string', description: 'Complete Markdown brief.' }, title: { type: 'string', minLength: 1, description: 'Owner-locale title.' }, titleViewerUserIds: { type: 'array', minItems: 1, maxItems: TASK_PAIR_TITLE_ACCESS_MAX_USERS, items: { type: 'string', minLength: 1, maxLength: TASK_PAIR_TITLE_ACCESS_MAX_USER_CHARS }, description: 'Brain-only legacy title viewer metadata.' } }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_TASK_CHECK]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_TASK_CHECK,
    description: 'Update checklist boxes only (never closes/advances pair).',
    inputSchema: objectSchema({ taskId: stringSchema('Optional task id.'), items: { type: 'array', items: { type: 'integer', minimum: 1 } }, box: { type: 'string', enum: ['implemented', 'audited'] }, checked: { type: 'boolean' } }, ['items', 'box', 'checked']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM]: {
    name: MEMORY_MCP_TOOL_NAMES.PAIR_RESOURCE_CLAIM,
    description: 'Claim/release resource.',
    inputSchema: objectSchema({
      taskId: stringSchema('Optional task id.'),
      action: { type: 'string', enum: [...TASK_PAIR_RESOURCE_CLAIM_ACTIONS], description: 'Default claim.' },
      resource: stringSchema('External resource (optional on release).'),
      mode: { type: 'string', enum: [...TASK_PAIR_RESOURCE_MODES], description: 'Required when claiming.' },
      ttlMs: { type: 'integer', minimum: TASK_PAIR_RESOURCE_MIN_TTL_MS, maximum: TASK_PAIR_RESOURCE_MAX_TTL_MS, description: `Lease ms (default ${TASK_PAIR_RESOURCE_DEFAULT_TTL_MS}).` },
      renew: { type: 'boolean' },
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.CALLBACK_UPDATE]: {
    name: MEMORY_MCP_TOOL_NAMES.CALLBACK_UPDATE,
    description: 'Update callback status/summary.',
    inputSchema: objectSchema({
      callbackId: stringSchema('Callback id (cb_...).'),
      status: stringSchema('New status.', { enum: [...CALLBACK_UPDATE_STATUSES] }),
      summary: { type: 'string', maxLength: CALLBACK_MAX_SUMMARY_CHARS, description: 'Concise summary.' },
      source: { type: 'string', maxLength: CALLBACK_MAX_SOURCE_CHARS, description: 'Source guard (e.g. repo, webhook).' },
      relatedTaskId: { type: 'string', maxLength: CALLBACK_MAX_RELATED_TASK_ID_CHARS, description: 'Related taskId (tsk_...).' },
      metadata: { type: 'object', additionalProperties: true, description: `JSON metadata (max ${CALLBACK_MAX_METADATA_BYTES} bytes).` },
    }, ['callbackId', 'status', 'summary']),
    outputSchema: statusSchema,
  },

  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_START]: {
    name: MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_START,
    description: 'Start new supervised work or an authorized replacement. Active-task addenda must append and cannot mint an assignment.',
    inputSchema: objectSchema({
      taskId: stringSchema('Optional stable task id. Omit to let daemon generate one.'),
      topLevelTaskId: stringSchema('Optional top-level task id. Defaults to taskId.'),
      classification: { type: 'string', enum: [...SUPERVISION_TASK_CLASSIFICATIONS], description: 'Task classification.' },
      role: { type: 'string', enum: ['coordinator', 'integration_owner', 'implementer', 'auditor'], description: 'Assignment role for the caller session.' },
      objective: stringSchema('Short objective/title.'),
      acceptance: { type: 'array', items: stringSchema('Acceptance item.'), description: 'Acceptance criteria.' },
      scopeFiles: { description: 'Optional provenance paths; unusable values are ignored, never restrict edits, and are never an implementation ACL.' },
      idempotencyKey: stringSchema('Retry key; replay returns the same taskId/assignmentId.'),
    }, ['role', 'objective']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_UPDATE]: {
    name: MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_UPDATE,
    description: 'Update the caller assignment; daemon lifecycle, revision, and audit gates remain authoritative.',
    inputSchema: objectSchema({
      assignmentId: stringSchema('Assignment id bound to this caller runtime.'),
      revision: stringSchema('Current/audit revision for stale-update rejection.'),
      auditAttemptId: stringSchema('Matching audit attempt id, when updating audit state.'),
      auditRevision: stringSchema('Matching audit revision.'),
      verdict: stringSchema('Audit verdict when applicable.'),
      blocker: stringSchema('Blocker reason when applicable.'),
      externalRunId: stringSchema('External run id, e.g. CI run.'),
      externalHeadSha: stringSchema('External run head SHA.'),
      externalTaskId: stringSchema('External task/workflow id.'),
    }, ['assignmentId']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_FINISH]: {
    name: MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_FINISH,
    description: 'Finish only the caller assignment; prose evidence never finalizes an integration task.',
    inputSchema: objectSchema({
      assignmentId: stringSchema('Caller-bound assignment.'),
      revision: stringSchema('Current revision.'),
      evidence: stringSchema('Bounded legacy assignment evidence.'),
    }, ['assignmentId', 'revision']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_PREFLIGHT]: {
    name: MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_PREFLIGHT,
    description: 'Validate an exact audited integration before Git side effects; return its finalize token.',
    inputSchema: objectSchema({
      assignmentId: stringSchema('Integration owner assignment.'),
      revision: stringSchema('Exact revision.'),
      auditAttemptId: stringSchema('Exact audit attempt.'),
      auditRevision: stringSchema('Exact audited revision.'),
      verdict: { type: 'string', enum: ['PASS'] },
      ownedFiles: { description: 'Optional attribution.' },
      integrationManifest: { description: 'Optional attribution.' },
      integrationOwner: stringSchema('Owner session.'),
      pushRemoteRef: stringSchema('Destination remote ref.'),
      stagedPaths: { description: 'Optional staged paths.' },
      conflictedPaths: { description: 'Optional conflicts.' },
      untrackedOtherOwnerPaths: { description: 'Optional foreign paths.' },
      externalRunId: stringSchema('Exact CI run id.'),
      externalHeadSha: stringSchema('Exact CI head SHA.', { pattern: '^[0-9a-f]{40}$' }),
      externalTaskId: stringSchema('Exact CI task id.'),
      ciResult: { type: 'string', enum: [...SUPERVISION_CI_SMOKE_STATUSES] },
    }, SUPERVISION_INTEGRATION_PREFLIGHT_REQUIRED_FIELDS),
    outputSchema: objectSchema({
      status: stringSchema('Result.'),
      preflightToken: stringSchema('Authority token.'),
      refusals: { type: 'array', items: { type: 'object', additionalProperties: true } },
    }),
  },
  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_FINALIZE]: {
    name: MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_FINALIZE,
    description: 'Atomically finalize one exact audited integration. PASS plus exact Git/push evidence is the finalization authority; CI is optional descriptive smoke.',
    inputSchema: objectSchema({
      assignmentId: stringSchema('Caller-bound integration owner assignment.'),
      revision: stringSchema('Exact combined revision.'),
      auditAttemptId: stringSchema('Exact overall matching audit attempt.'),
      auditRevision: stringSchema('Exact overall audited revision.'),
      verdict: { type: 'string', enum: ['PASS'] },
      ownedFiles: { description: 'Caller-reported attribution data; unusable values are ignored.' },
      integrationManifest: { description: 'Caller-reported manifest data; unusable values are ignored.' },
      integrationOwner: stringSchema('Canonical integration owner session.'),
      preflightToken: stringSchema('Pre-Git authority token. Required for pushResult=pushed; an exact verified already_present backfill may omit it.', {
        pattern: '^sha256:[a-f0-9]{64}$',
      }),
      commitSha: stringSchema('Exact pushed commit.', { pattern: '^[0-9a-f]{40}$' }),
      pushResult: { type: 'string', enum: ['pushed', 'already_present'] },
      pushRemoteRef: stringSchema('Exact pushed remote ref.'),
      stagedPaths: { description: 'Caller-reported staged data; unusable values are ignored.' },
      conflictedPaths: { description: 'Caller-reported conflict data; unusable values are ignored.' },
      untrackedOtherOwnerPaths: { description: 'Caller-reported untracked data; unusable values are ignored.' },
      externalRunId: stringSchema('Optional current-commit CI run id; required only when ciResult describes a queried run.'),
      externalHeadSha: stringSchema('Optional queried CI run head SHA.', { pattern: '^[0-9a-f]{40}$' }),
      externalTaskId: stringSchema('Optional external workflow id.'),
      ciResult: {
        type: 'string',
        enum: [...SUPERVISION_CI_SMOKE_STATUSES],
        description: 'Optional CI smoke state; every outcome including failure is descriptive and non-blocking.',
      },
      evidence: stringSchema('Bounded structured-finalization note.'),
    }, SUPERVISION_INTEGRATION_FINALIZATION_REQUIRED_FIELDS),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_FILE_EVENT]: {
    name: MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_FILE_EVENT,
    description: 'Record a caller-reported repository file event; new paths expand provenance without blocking, and no filesystem or Git scan is implied.',
    inputSchema: objectSchema({
      assignmentId: stringSchema('Assignment id bound to this caller runtime.'),
      filePath: stringSchema('Normalized repo-relative path.'),
      operation: { type: 'string', enum: [...SUPERVISION_TASK_FILE_OPERATIONS], description: 'File operation.' },
      beforeHash: stringSchema('Optional before content hash.'),
      afterHash: stringSchema('Optional after content hash.'),
      tool: stringSchema('Tool name, e.g. apply_patch/Edit/Write/shell.'),
      source: stringSchema('Caller/tool source.'),
      idempotencyKey: stringSchema('Retry key for duplicate caller-reported delivery.'),
    }, ['assignmentId', 'filePath', 'operation']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.SEND_STOP]: {
    name: MEMORY_MCP_TOOL_NAMES.SEND_STOP,
    description: 'Stop sibling active turn (queued messages stay; caller invalid).',
    inputSchema: objectSchema({
      target: stringSchema('Exact send_list_targets.target, or creator-only result.clone.target for an execution clone (required unless broadcast=true; never label/agentType).'),
      broadcast: booleanSchema('Project-scoped stop for all sendable siblings.'),
      idempotencyKey: stringSchema(`Retry key (${MEMORY_MCP_CAPS.SEND_MESSAGE_IDEMPOTENCY_WINDOW_MS} ms dedup).`),
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.DESTROY_EXECUTION_CLONE]: {
    name: MEMORY_MCP_TOOL_NAMES.DESTROY_EXECUTION_CLONE,
    description: 'Destroy execution clone (creator only; replay after removal returns target_not_found without recreating).',
    inputSchema: objectSchema({
      target: stringSchema('Exact clone target from originating clone send (result.clone.target).'),
      idempotencyKey: stringSchema(IDEMPOTENCY_KEY_DESC),
    }, ['target']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF]: {
    name: MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF,
    description: `Preferred self-wakeup for current session; Identity is automatic. deterministic/structured (imcodes exec): preCheck 0 tokens on OK, no SILENT. Min ${MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES}m (<${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m: shortIntervalReason).`,
    inputSchema: objectSchema({
      cronExpr: stringSchema(`Cron expr (min ${MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES}m; >=${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m keepalive default; <${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m needs shortIntervalReason).`),
      shortIntervalReason: stringSchema(SHORT_INTERVAL_REASON_DESC),
      message: stringSchema('Wakeup message (supports {{exitCode}}, {{stdout}}, {{stderr}}, {{matchedRules}}, {{logFile}} when preCheck triggers; otherwise summary + Result file path is auto-appended).'),
      name: stringSchema(CRON_JOB_NAME_FIELD_DESC),
      timezone: stringSchema('Optional cron timezone.'),
      expiresAt: stringSchema(`Epoch-ms or offset-ISO expiry (<= ${MEMORY_MCP_CAPS.CRON_EXPIRES_AT_MAX_DAYS}d).`),
      completionPolicy: stringSchema('recurring or bounded until_complete (self-cancel only after overall goal completes).', {
        enum: [CRON_COMPLETION_POLICY.RECURRING, CRON_COMPLETION_POLICY.UNTIL_COMPLETE],
      }),
      onlyWhenIdle: booleanSchema('Default true.'),
      preCheck: { ...CRON_PRECHECK_INPUT_SCHEMA, description: CRON_PRECHECK_GUIDE },
    }, ['cronExpr', 'message']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF]: {
    name: MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF,
    description: 'Tune self-wakeup (script-first deterministic preCheck/message/idle/schedule).',
    inputSchema: objectSchema({
      id: stringSchema('Job id.'),
      cronExpr: stringSchema(`Cron expr (min ${MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES}m; <${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m needs shortIntervalReason).`),
      shortIntervalReason: stringSchema(SHORT_INTERVAL_REASON_DESC),
      message: stringSchema('Replacement message (supports {{exitCode}}, {{stdout}}, {{stderr}}, {{matchedRules}}, {{logFile}}).'),
      name: stringSchema(CRON_JOB_NAME_FIELD_DESC),
      timezone: stringSchema('Replacement timezone.'),
      expiresAt: stringSchema(`Epoch-ms or offset-ISO expiry (<= ${MEMORY_MCP_CAPS.CRON_EXPIRES_AT_MAX_DAYS}d).`),
      completionPolicy: stringSchema('Lifecycle policy.', {
        enum: [CRON_COMPLETION_POLICY.RECURRING, CRON_COMPLETION_POLICY.UNTIL_COMPLETE],
      }),
      onlyWhenIdle: booleanSchema('Default true.'),
      force: booleanSchema('Required when changing recurring to until_complete.'),
      preCheck: { type: ['object', 'null'], description: `${CRON_PRECHECK_GUIDE} Pass null to clear.` },
    }, ['id']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF]: {
    name: MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF,
    description: 'Cancel self-wakeup; recurring needs force=true, until_complete may self-cancel.',
    inputSchema: objectSchema({
      id: stringSchema('Job id (exclusive with name/all).'),
      name: stringSchema('Exact job name (exclusive with id/all).'),
      all: booleanSchema('Cancel all self jobs.'),
      force: booleanSchema('Required to delete recurring jobs (explicit user request only).'),
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.CRON_CREATE]: {
    name: MEMORY_MCP_TOOL_NAMES.CRON_CREATE,
    description: `Same-project command (+preCheck) or send (self: cron_create_self + preCheck; deterministic tasks). Min ${MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES} minutes (<${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m: shortIntervalReason).`,
    inputSchema: objectSchema({
      name: stringSchema(CRON_JOB_NAME_FIELD_DESC),
      cronExpr: stringSchema(`Cron expr (min ${MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES} minutes; <${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m needs shortIntervalReason).`),
      shortIntervalReason: stringSchema(SHORT_INTERVAL_REASON_DESC),
      projectName: stringSchema('Caller project.'),
      targetRole: stringSchema('Target main role (default brain).'),
      targetSessionName: {
        type: ['string', 'null'],
        description: 'Target or send source session (deck_<proj>_<role>, deck_sub_*, or null).',
      },
      action: { type: 'object', description: 'Action { type: "command", command, onlyWhenIdle?, preCheck? } (owner preCheck) or { type: "send", ... }; onlyWhenIdle queues without expiry until idle (default true).', additionalProperties: true },
      timezone: stringSchema('Optional cron timezone.'),
      expiresAt: stringSchema(`Epoch-ms or offset-ISO expiry (<=${MEMORY_MCP_CAPS.CRON_EXPIRES_AT_MAX_DAYS}d; future sends only).`),
      completionPolicy: stringSchema('Lifecycle policy (default recurring).', {
        enum: [CRON_COMPLETION_POLICY.RECURRING, CRON_COMPLETION_POLICY.UNTIL_COMPLETE],
      }),
    }, ['name', 'cronExpr', 'action']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.CRON_LIST]: {
    name: MEMORY_MCP_TOOL_NAMES.CRON_LIST,
    description: 'List scoped cron jobs.',
    inputSchema: objectSchema({
      projectName: stringSchema('Project filter.'),
      limit: numberSchema(`Max items (<= ${MEMORY_MCP_CAPS.CRON_LIST_MAX_LIMIT}).`, { minimum: 1, maximum: MEMORY_MCP_CAPS.CRON_LIST_MAX_LIMIT }),
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.CRON_UPDATE]: {
    name: MEMORY_MCP_TOOL_NAMES.CRON_UPDATE,
    description: `Update same-project command/send cron (min ${MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES} minutes; <${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m: shortIntervalReason).`,
    inputSchema: objectSchema({
      id: stringSchema('Job id.'),
      name: stringSchema(CRON_JOB_NAME_FIELD_DESC),
      cronExpr: stringSchema(`Cron expr (min ${MEMORY_MCP_CAPS.CRON_MIN_INTERVAL_MINUTES} minutes; <${MEMORY_MCP_CAPS.CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES}m needs shortIntervalReason).`),
      shortIntervalReason: stringSchema(SHORT_INTERVAL_REASON_DESC),
      projectName: stringSchema('Project filter.'),
      targetRole: stringSchema('Target main role.'),
      targetSessionName: {
        type: ['string', 'null'],
        description: 'Target or send source session (deck_<proj>_<role>, deck_sub_*, or null to clear).',
      },
      action: { type: 'object', description: 'Replacement command or send action (onlyWhenIdle queues without expiry until idle; default true, tunable).', additionalProperties: true },
      timezone: stringSchema('Replacement cron timezone.'),
      expiresAt: stringSchema(`Epoch-ms/offset-ISO expiry (<=${MEMORY_MCP_CAPS.CRON_EXPIRES_AT_MAX_DAYS}d; future sends only).`),
      completionPolicy: stringSchema('Lifecycle policy.', {
        enum: [CRON_COMPLETION_POLICY.RECURRING, CRON_COMPLETION_POLICY.UNTIL_COMPLETE],
      }),
      force: booleanSchema('Required when changing recurring to until_complete.'),
    }, ['id']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.CRON_DELETE]: {
    name: MEMORY_MCP_TOOL_NAMES.CRON_DELETE,
    description: 'Delete cron by id; recurring jobs require force.',
    inputSchema: objectSchema({
      id: stringSchema('Job id.'),
      force: booleanSchema('Required for agent deletion of recurring jobs.'),
    }, ['id']),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.CRON_PAUSE_SELF]: { name: MEMORY_MCP_TOOL_NAMES.CRON_PAUSE_SELF, description: 'Pause a current-session cron job.', inputSchema: objectSchema({ id: stringSchema('Job id.') }, ['id']), outputSchema: statusSchema },
  [MEMORY_MCP_TOOL_NAMES.CRON_RESUME_SELF]: { name: MEMORY_MCP_TOOL_NAMES.CRON_RESUME_SELF, description: 'Resume a current-session cron job.', inputSchema: objectSchema({ id: stringSchema('Job id.') }, ['id']), outputSchema: statusSchema },
  [MEMORY_MCP_TOOL_NAMES.CRON_PAUSE]: { name: MEMORY_MCP_TOOL_NAMES.CRON_PAUSE, description: 'Pause a scoped cron job.', inputSchema: objectSchema({ id: stringSchema('Job id.') }, ['id']), outputSchema: statusSchema },
  [MEMORY_MCP_TOOL_NAMES.CRON_RESUME]: { name: MEMORY_MCP_TOOL_NAMES.CRON_RESUME, description: 'Resume a scoped cron job.', inputSchema: objectSchema({ id: stringSchema('Job id.') }, ['id']), outputSchema: statusSchema },
  [MEMORY_MCP_TOOL_NAMES.LIST_MACHINES]: {
    name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES,
    description:
      'Discover nodeIds, availability, controlMode, kvmFeatures; do not call it as a preflight if nodeId known. `imcodes machines --json`. FULL only.',
    inputSchema: objectSchema({
      includeOffline: booleanSchema('Include offline/exec-disabled machines (default false).'),
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      machines: {
        type: 'array',
        description: 'Controllable machines.',
        maxItems: MACHINE_LIST_MAX_ITEMS,
        items: objectSchema({
          name: stringSchema('Canonical nodeId.', { minLength: CONTROLLED_NODE_ID_LENGTH, maxLength: CONTROLLED_NODE_ID_LENGTH, pattern: CONTROLLED_NODE_ID_PATTERN_SOURCE }),
          displayName: stringSchema('Display name.'),
          os: stringSchema('OS (win | mac | linux).', { enum: [...ENROLLMENT_OSES] }),
          online: booleanSchema('Advisory online flag.'),
          execEnabled: booleanSchema('Exec enabled flag.'),
          role: stringSchema('Node role.', { enum: [NODE_ROLE.CONTROLLED] }),
          controlMode: stringSchema('Control mode (aikvm | remote_desktop | headless).', { enum: [...MACHINE_CONTROL_MODES] }),
          kvmFeatures: { type: 'array', description: 'AIKVM hardware features.', items: stringSchema('', { enum: [...MACHINE_KVM_FEATURES] }) },
          teamIds: { type: 'array', description: 'Group ids.', items: stringSchema('') },
          teamNames: { type: 'array', description: 'Group names.', items: stringSchema('') },
          externalMcpGroups: {
            type: 'array',
            description: 'External MCP extension groups.',
            items: objectSchema({
              id: stringSchema('Extension group id.'),
              summary: stringSchema('Extension group summary.'),
              toolCount: { type: 'number', description: 'Tool count.' },
            }, ['id', 'summary', 'toolCount']),
          },
        }, ['name', 'online', 'execEnabled', 'role']),
      },
    }, ['status', 'machines']),
  },
  [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE]: {
    name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE,
    description:
      'Run shell/CLI/executable (e.g. ipmitool.exe) in session 0/SYSTEM; MUST use exec_remote (shell_session1=active user). Pass canonical 10-digit nodeId or ^^(nodeId) without list_machines (deprecated noncanonical legacy ref_name). Private: NEVER repeat or summarize its text; record only the task dispatch and bounded outcome facts. CLI: `imcodes exec <nodeId> -- <cmd>`; Py: `Imcodes().exec(...)`. FULL only.',
    inputSchema: objectSchema({
      machine: stringSchema(MACHINE_TARGET_PARAM_DESC, { minLength: 1, maxLength: MACHINE_TARGET_MAX, pattern: MACHINE_TARGET_PATTERN.source }),
      command: stringSchema(`Command (<= ${REMOTE_EXEC_MAX_COMMAND_BYTES} UTF-8 bytes).`),
      shell: stringSchema(`Shell (${REMOTE_EXEC_SHELLS.join(', ')}).`, { enum: [...REMOTE_EXEC_SHELLS] }),
      timeoutMs: numberSchema(`Timeout ms (defaults to ${REMOTE_EXEC_DEFAULT_TIMEOUT_MS}, [${REMOTE_EXEC_MIN_TIMEOUT_MS}, ${REMOTE_EXEC_MAX_TIMEOUT_MS}]).`, { minimum: REMOTE_EXEC_MIN_TIMEOUT_MS, maximum: REMOTE_EXEC_MAX_TIMEOUT_MS }),
    }, ['machine', 'command']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      outcome: stringSchema(`Outcome (${REMOTE_EXEC_OUTCOMES.join(' | ')}).`, { enum: [...REMOTE_EXEC_OUTCOMES] }),
      ok: booleanSchema('Spawned and exited flag.'),
      exitCode: { type: ['number', 'null'], description: 'Exit code or null.' },
      stdout: stringSchema('Captured stdout.'),
      stderr: stringSchema('Captured stderr.'),
      timedOut: booleanSchema('True on node_timeout.'),
      truncated: booleanSchema('True when output capped.'),
      durationMs: numberSchema('Duration in ms.', { minimum: 0 }),
      diagnostic: stringSchema('Optional control-plane/403 diagnostic when dispatched_no_result.'),
      error: stringSchema('Detail on node_timeout/spawn_error.', { minLength: 1 }),
    }, ['status', 'outcome']),
  },
  [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_LIST]: {
    name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_LIST,
    description: 'List live exec_remote workloads & memory headroom (bypasses spawn cap). FULL only.',
    inputSchema: objectSchema({
      machine: stringSchema(MACHINE_TARGET_PARAM_DESC, { minLength: 1, maxLength: MACHINE_TARGET_MAX, pattern: MACHINE_TARGET_PATTERN.source }),
    }, ['machine']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      machine: stringSchema('Target.'),
      workloads: {
        type: 'array',
        items: objectSchema({
          id: stringSchema(''),
          unit: stringSchema(''),
          shell: stringSchema(''),
          commandPreview: stringSchema(''),
          pid: numberSchema('', { minimum: 1 }),
          rssBytes: numberSchema('', { minimum: 0 }),
          elapsedMs: numberSchema('', { minimum: 0 }),
          state: stringSchema('', { enum: ['running', 'stopping', 'orphaned_scope'] }),
          tracked: booleanSchema(''),
        }, ['id', 'commandPreview', 'state', 'tracked']),
      },
      liveScopeCount: numberSchema('', { minimum: 0 }),
      maxLiveScopes: numberSchema('', { minimum: 1 }),
      sliceMemoryBytes: numberSchema('', { minimum: 0 }),
      hostTotalRamBytes: numberSchema('', { minimum: 0 }),
      hostAvailableRamBytes: numberSchema('', { minimum: 0 }),
    }, ['status', 'machine', 'workloads']),
  },
  [MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_STOP]: {
    name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_STOP,
    description: 'Stop tracked exec_remote workloads or imcodes-exec-*.scope units (never PTY shells). FULL only.',
    inputSchema: objectSchema({
      machine: stringSchema(MACHINE_TARGET_PARAM_DESC, { minLength: 1, maxLength: MACHINE_TARGET_MAX, pattern: MACHINE_TARGET_PATTERN.source }),
      workload: stringSchema('Workload id or imcodes-exec-*.scope unit.', { minLength: 1, maxLength: 128 }),
      all: booleanSchema('Stop all exec workloads.'),
    }, ['machine']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      machine: stringSchema('Target.'),
      stopped: { type: 'array', items: stringSchema('') },
      notFound: { type: 'array', items: stringSchema('') },
    }, ['status', 'machine', 'stopped', 'notFound']),
  },
  [MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE]: {
    name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE,
    description: 'Send file (direct/relay<=2GiB; unsafe/credential paths rejected; canonical 10-digit nodeId/^^(nodeId) without list_machines; deprecated noncanonical legacy ref_name). CLI: `imcodes file send <nodeId> <src>`. FULL only.',
    inputSchema: objectSchema({
      machine: stringSchema(MACHINE_TARGET_PARAM_DESC, { minLength: 1, maxLength: MACHINE_TARGET_MAX, pattern: MACHINE_TARGET_PATTERN.source }),
      sourcePath: stringSchema(`Path <=${FILE_TRANSFER_PATH_MAX_BYTES} UTF-8 bytes.`),
    }, ['machine', 'sourcePath']),
    outputSchema: objectSchema({
      status: stringSchema('', { enum: ['ok'] }),
      machine: stringSchema(''),
      remotePath: stringSchema(''),
      attachmentId: stringSchema(''),
      size: numberSchema('', { minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      transport: stringSchema('', { enum: Object.values(MACHINE_FILE_TRANSFER_TRANSPORT) }),
    }, ['status', 'machine', 'remotePath', 'attachmentId', 'size', 'transport']),
  },
  [MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE]: {
    name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE,
    description: 'Fetch file (direct/relay; canonical 10-digit nodeId/^^(nodeId) without list_machines; deprecated noncanonical legacy ref_name; atomic, overwrite=false). CLI: `imcodes file fetch <nodeId> <src> <dst>`. FULL only.',
    inputSchema: objectSchema({
      machine: stringSchema(MACHINE_TARGET_PARAM_DESC, { minLength: 1, maxLength: MACHINE_TARGET_MAX, pattern: MACHINE_TARGET_PATTERN.source }),
      sourcePath: stringSchema(`Remote file path (<= ${FILE_TRANSFER_PATH_MAX_BYTES} bytes).`),
      destinationPath: stringSchema(`Local destination path (<= ${FILE_TRANSFER_PATH_MAX_BYTES} bytes).`),
      overwrite: booleanSchema('Overwrite existing file (default false).'),
    }, ['machine', 'sourcePath', 'destinationPath']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      machine: stringSchema('Resolved target.'),
      destinationPath: stringSchema('Committed local path.'),
      attachmentId: stringSchema('Transfer/attachment id.'),
      size: numberSchema('Byte count.', { minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      transport: stringSchema('Transport mode.', { enum: Object.values(MACHINE_FILE_TRANSFER_TRANSPORT) }),
    }, ['status', 'machine', 'destinationPath', 'attachmentId', 'size', 'transport']),
  },
  [MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS]: {
    name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS,
    description: 'Read OCU docs on demand by topic (overview, workflow, tools, browser, windows, kvm, safety) for element-tree usage, batching, DPI, AIKVM BIOS/install, and safety. FULL only.',
    inputSchema: objectSchema({
      topic: stringSchema('Doc topic.', { enum: [...COMPUTER_USE_DOC_TOPICS] }),
    }, ['topic']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      topic: stringSchema('Topic.', { enum: [...COMPUTER_USE_DOC_TOPICS] }),
      text: stringSchema('Guidance text.'),
    }, ['status', 'topic', 'text']),
  },
  [MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL]: {
    name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL,
    description: 'Do not use GUI OCU for a shell/CLI/executable request; does not mean the machine is unauthorized or uncontrollable. Target local or canonical 10-digit nodeId (machines=[...] batch) without list_machines (deprecated noncanonical legacy ref_name). Reads UI trees (AX/UIA/AT-SPI) via list_apps -> accessibility_tree/get_app_state (browser_snapshot/browser_*). Prefer element-index, browser_batch (after load, not about:blank; returnSnapshotAfter:true), action_batch (stepDelayMs/delayBeforeMs 0..10000|[min,max], stepRetries/retries 0..3, retryDelayMs 0..5000|[min,max], returnStateAfter:"app_state"|"snapshot"), wait_for_screen_change (includeImage:false); docs: computer_use_docs. CLI: `imcodes rcu <nodeId> <action>`.',
    inputSchema: objectSchema({
      machine: stringSchema('Canonical nodeId, complete ^^(nodeId) marker, legacy ref_name, or local.', { minLength: 1, maxLength: MACHINE_TARGET_MAX, pattern: MACHINE_TARGET_PATTERN.source }),
      machines: {
        type: 'array',
        description: `1..${COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS} targets.`,
        minItems: 1,
        maxItems: COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS,
        items: { type: 'string', minLength: 1, maxLength: MACHINE_TARGET_MAX, pattern: MACHINE_TARGET_PATTERN.source },
      },
      tool: stringSchema('OCU/browser/KVM action (see enum).', { enum: [...COMPUTER_USE_TOOLS] }),
      arguments: { type: 'object', description: `Args (<=${COMPUTER_USE_MAX_ARGUMENT_BYTES}B): {app,maxNodes?,maxDepth?} (tree/state); {app,element_index}|{app,x,y} (click; prefer element_index+snapshotId; macOS native {app,x,y} is window-relative while tree frames are screen-absolute; AIKVM x/y is frame-relative); {app,element_index,value} (set_value); {app?,text}/{app?,key}; {app,from_x,from_y,to_x,to_y,duration_ms?}; wait_for_screen_change {region?:{x,y,width,height},timeoutMs?,pollIntervalMs?,threshold?,includeImage?:false}; browser_batch {steps:[{tool:"browser_fill",arguments:{selector,value}},{tool:"browser_click",arguments:{selector}}],returnSnapshotAfter:true}; action_batch {app,steps:[{tool:"click",arguments:{app,element_index}},{tool:"type_text",arguments:{text}}],stepDelayMs?,stepRetries?,retryDelayMs?,returnStateAfter:"app_state"}; delayBeforeMs?/stepDelayMs? 0..10000|[min,max]ms; retries 0..3; retryDelayMs 0..5000|[min,max]ms; drag ${COMPUTER_USE_DRAG_DURATION_MIN_MS}..${COMPUTER_USE_DRAG_DURATION_MAX_MS}ms.`, additionalProperties: true },
      timeoutMs: numberSchema(`GUI/browser ${COMPUTER_USE_MIN_TIMEOUT_MS}..${COMPUTER_USE_MAX_TIMEOUT_MS} (default ${COMPUTER_USE_DEFAULT_TIMEOUT_MS}), shell_session1 ..${COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS} (default ${COMPUTER_USE_SHELL_SESSION1_DEFAULT_TIMEOUT_MS}).`, { minimum: COMPUTER_USE_MIN_TIMEOUT_MS, maximum: COMPUTER_USE_SHELL_SESSION1_MAX_TIMEOUT_MS }),
      maxConcurrency: numberSchema(`1..${COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY} (default ${COMPUTER_USE_MULTI_MACHINE_DEFAULT_CONCURRENCY}).`, { minimum: 1, maximum: COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY }),
      continueOnError: { type: 'boolean' },
    }, ['tool']),
    outputSchema: objectSchema({
      status: { type: 'string', enum: ['ok'] },
      outcome: stringSchema('Outcome.', { enum: [...COMPUTER_USE_OUTCOMES] }),
      result: { type: 'object', additionalProperties: true },
      diagnostic: { type: 'string' },
      batch: { type: 'boolean' },
      summary: { type: 'object' },
      results: { type: 'array', items: { type: 'object' } },
    }, ['status']),
  },
  [MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_GET]: {
    name: MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_GET,
    description: 'Read UI-tree blocklist apps.',
    inputSchema: objectSchema({}),
    outputSchema: objectSchema({
      status: { type: 'string', enum: ['ok'] },
      apps: { type: 'array', items: { type: 'string' } },
      defaults: { type: 'array', items: { type: 'string' } },
    }, ['status', 'apps', 'defaults']),
  },
  [MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_SET]: {
    name: MEMORY_MCP_TOOL_NAMES.UI_TREE_BLOCKLIST_SET,
    description: 'Update UI-tree blocklist (owner only).',
    inputSchema: objectSchema({
      action: { type: 'string', enum: [...UI_TREE_BLOCKLIST_ACTION_LIST] },
      apps: { type: 'array', items: { type: 'string' } },
    }, ['action']),
    outputSchema: objectSchema({
      status: { type: 'string', enum: ['ok'] },
      apps: { type: 'array', items: { type: 'string' } },
      added: { type: 'array', items: { type: 'string' } },
      removed: { type: 'array', items: { type: 'string' } },
      defaults: { type: 'array', items: { type: 'string' } },
    }, ['status', 'apps', 'added', 'removed', 'defaults']),
  },
  [MEMORY_MCP_TOOL_NAMES.CLOUD_DOCS]: {
    name: MEMORY_MCP_TOOL_NAMES.CLOUD_DOCS,
    description: 'Run `imcodes cloud-docs` (["list"], ["read","<docId>"], ["docs"]). Cite `[CloudDoc: <name> | id=<docId>]` on every turn and every mention incl. rename (never bare filename; id=<docId>). FULL only.',
    inputSchema: objectSchema({
      args: {
        type: 'array',
        description: 'CLI argv array, e.g. ["list"] or ["builder","--type","docx","--name","Spec.docx","--script-file","C:\\work\\s.js"].',
        items: { type: 'string' },
      },
      command: stringSchema('CLI command string (defaults to "--help" if args/command omitted).'),
    }),
    outputSchema: statusSchema,
  },
  [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN]: {
    name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_OPEN,
    description: 'Open E2E TCP tunnel (127.0.0.1 on listenNode). CLI: `imcodes port-forward open`; Py: `with Imcodes().port_forward(...)`. FULL only.',
    inputSchema: objectSchema({
      targetNode: stringSchema('Target nodeId, ^^(nodeId), serverId, or self.', { minLength: 1, maxLength: 128 }),
      targetPort: numberSchema('Target TCP port (1..65535).', { minimum: 1, maximum: 65_535 }),
      listenNode: stringSchema('Listen node (default self).', { minLength: 1, maxLength: 128 }),
      listenPort: numberSchema('Loopback listen port (0=ephemeral).', { minimum: 0, maximum: 65_535 }),
      targetHost: stringSchema('Target host (default 127.0.0.1).', { minLength: 1, maxLength: PORT_FORWARD_LIMITS.MAX_HOST_LENGTH }),
      ttlSeconds: numberSchema(`TTL seconds (default ${PORT_FORWARD_LIMITS.DEFAULT_TTL_SECONDS}).`, { minimum: PORT_FORWARD_LIMITS.MIN_TTL_SECONDS, maximum: PORT_FORWARD_LIMITS.MAX_TTL_SECONDS }),
      transport: stringSchema(`Transport: ${PORT_FORWARD_TRANSPORT_PREFS.join(' | ')} (default auto).`, { enum: [...PORT_FORWARD_TRANSPORT_PREFS] }),
      label: stringSchema('Optional label.', { maxLength: PORT_FORWARD_LIMITS.MAX_LABEL_LENGTH }),
    }, ['targetNode', 'targetPort']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      tunnelId: stringSchema('Tunnel id.'),
      listenNode: stringSchema('Listen node.'),
      listenNodeId: stringSchema('Listen nodeId.'),
      listenHost: stringSchema('127.0.0.1.'),
      listenPort: numberSchema('Bound port.', { minimum: 1, maximum: 65_535 }),
      localEndpoint: stringSchema('127.0.0.1:<port>.'),
      targetNode: stringSchema('Target node.'),
      targetNodeId: stringSchema('Target nodeId.'),
      targetHost: stringSchema('Target host.'),
      targetPort: numberSchema('Target port.', { minimum: 1, maximum: 65_535 }),
      transportMode: stringSchema('Transport.', { enum: [...PORT_FORWARD_TRANSPORTS] }),
      expiresAt: numberSchema('Expiry epoch ms.', { minimum: 0 }),
      label: stringSchema('Label.'),
    }, ['status', 'tunnelId', 'listenNode', 'listenHost', 'listenPort', 'localEndpoint', 'targetNode', 'targetHost', 'targetPort', 'transportMode', 'expiresAt']),
  },
  [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_LIST]: {
    name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_LIST,
    description: 'List active tunnels. CLI: `imcodes port-forward list`. FULL only.',
    inputSchema: objectSchema({
      node: stringSchema('Filter by nodeId, serverId, or self.', { minLength: 1, maxLength: 128 }),
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      tunnels: {
        type: 'array',
        maxItems: PORT_FORWARD_LIMITS.MAX_LIST_TUNNELS,
        items: objectSchema({
          tunnelId: stringSchema('Tunnel id.'),
          listenNode: stringSchema('Listen node.'),
          listenNodeId: stringSchema('Listen nodeId.'),
          listenHost: stringSchema('127.0.0.1.'),
          listenPort: numberSchema('Bound port.', { minimum: 1, maximum: 65_535 }),
          localEndpoint: stringSchema('127.0.0.1:<port>.'),
          targetNode: stringSchema('Target node.'),
          targetNodeId: stringSchema('Target nodeId.'),
          targetHost: stringSchema('Target host.'),
          targetPort: numberSchema('Target port.', { minimum: 1, maximum: 65_535 }),
          transportMode: stringSchema('Transport.', { enum: [...PORT_FORWARD_TRANSPORTS] }),
          activeConnections: numberSchema('Active TCP streams.', { minimum: 0 }),
          bytesSent: numberSchema('Bytes sent.', { minimum: 0 }),
          bytesReceived: numberSchema('Bytes received.', { minimum: 0 }),
          createdAt: numberSchema('Created epoch ms.', { minimum: 0 }),
          expiresAt: numberSchema('Expiry epoch ms.', { minimum: 0 }),
          label: stringSchema('Label.'),
        }, ['tunnelId', 'listenNode', 'listenHost', 'listenPort', 'localEndpoint', 'targetNode', 'targetHost', 'targetPort', 'transportMode', 'activeConnections', 'bytesSent', 'bytesReceived', 'createdAt', 'expiresAt']),
      },
    }, ['status', 'tunnels']),
  },
  [MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE]: {
    name: MEMORY_MCP_TOOL_NAMES.PORT_FORWARD_CLOSE,
    description: 'Close tunnel by id or all=true. CLI: `imcodes port-forward close`. FULL only.',
    inputSchema: objectSchema({
      tunnelId: stringSchema('Tunnel id.', { minLength: 1, maxLength: 64 }),
      all: booleanSchema('Close all active tunnels.'),
      node: stringSchema('Node filter when all=true.', { minLength: 1, maxLength: 128 }),
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      closedCount: numberSchema('Closed count.', { minimum: 0 }),
      closedTunnelIds: {
        type: 'array',
        items: stringSchema('Closed tunnel id.'),
      },
    }, ['status', 'closedCount', 'closedTunnelIds']),
  },
  [MEMORY_MCP_TOOL_NAMES.RENAME_MACHINE]: {
    name: MEMORY_MCP_TOOL_NAMES.RENAME_MACHINE,
    description: 'Rename machine display name. FULL only.',
    inputSchema: objectSchema({
      machine: stringSchema('nodeId, ^^(nodeId), or serverId.', { minLength: 1, maxLength: 128 }),
      displayName: stringSchema(`New name (1..${MACHINE_DISPLAY_NAME_MAX}).`, { minLength: 1, maxLength: MACHINE_DISPLAY_NAME_MAX }),
    }, ['machine', 'displayName']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      machine: stringSchema('Canonical nodeId.'),
      serverId: stringSchema('Server id.'),
      displayName: stringSchema('Saved display name.'),
    }, ['status', 'machine', 'serverId', 'displayName']),
  },
  [MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK]: {
    name: MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK,
    description: `Set/clear machine remark (<=${SERVER_REMARK_MAX_CHARS} cp; null/"" clears). FULL only.`,
    inputSchema: objectSchema({
      machine: stringSchema('nodeId, ^^(nodeId), or serverId.', { minLength: 1, maxLength: 128 }),
      remark: { type: ['string', 'null'], description: `Remark <=${SERVER_REMARK_MAX_CHARS} cp; null or "" clears.` },
    }, ['machine', 'remark']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      machine: stringSchema('Canonical nodeId.'),
      serverId: stringSchema('Server id.'),
      remark: { type: ['string', 'null'], description: 'Saved remark or null.' },
    }, ['status', 'machine', 'serverId', 'remark']),
  },
  [MEMORY_MCP_TOOL_NAMES.LIST_MACHINE_GROUPS]: {
    name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINE_GROUPS,
    description: 'List machine groups. FULL only.',
    inputSchema: objectSchema({}),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      groups: {
        type: 'array',
        items: objectSchema({
          id: stringSchema('Group id.'),
          name: stringSchema('Group name.'),
          role: stringSchema('Role.'),
        }, ['id', 'name', 'role']),
      },
    }, ['status', 'groups']),
  },
  [MEMORY_MCP_TOOL_NAMES.ADD_MACHINE_TO_GROUP]: {
    name: MEMORY_MCP_TOOL_NAMES.ADD_MACHINE_TO_GROUP,
    description: 'Add machine to group (teamId/groupName). FULL only.',
    inputSchema: objectSchema({
      machine: stringSchema('nodeId, ^^(nodeId), or serverId.', { minLength: 1, maxLength: 128 }),
      teamId: stringSchema('Group id.', { minLength: 1, maxLength: 128 }),
      groupName: stringSchema('Exact group name.', { minLength: 1, maxLength: 120 }),
    }, ['machine']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      machine: stringSchema('Canonical nodeId.'),
      serverId: stringSchema('Server id.'),
      teamId: stringSchema('Group id.'),
      groupName: stringSchema('Group name.'),
      member: booleanSchema('True.'),
    }, ['status', 'machine', 'serverId', 'teamId', 'member']),
  },
  [MEMORY_MCP_TOOL_NAMES.REMOVE_MACHINE_FROM_GROUP]: {
    name: MEMORY_MCP_TOOL_NAMES.REMOVE_MACHINE_FROM_GROUP,
    description: 'Remove machine from group (teamId/groupName). FULL only.',
    inputSchema: objectSchema({
      machine: stringSchema('nodeId, ^^(nodeId), or serverId.', { minLength: 1, maxLength: 128 }),
      teamId: stringSchema('Group id.', { minLength: 1, maxLength: 128 }),
      groupName: stringSchema('Exact group name.', { minLength: 1, maxLength: 120 }),
    }, ['machine']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      machine: stringSchema('Canonical nodeId.'),
      serverId: stringSchema('Server id.'),
      teamId: stringSchema('Group id.'),
      groupName: stringSchema('Group name.'),
      member: booleanSchema('False.'),
    }, ['status', 'machine', 'serverId', 'teamId', 'member']),
  },
  [MEMORY_MCP_TOOL_NAMES.ASK_USER]: {
    name: MEMORY_MCP_TOOL_NAMES.ASK_USER,
    description: 'Ask user an interactive question (card+push). Put recommended first marked (Recommended). End turn to wait.',
    inputSchema: objectSchema({
      questions: {
        type: 'array',
        minItems: 1,
        description: 'Questions to ask.',
        items: objectSchema({
          question: stringSchema('Question text.'),
          header: stringSchema('Short header.'),
          multiSelect: booleanSchema('Allow multiple answers.'),
          options: {
            type: 'array',
            description: 'Choices.',
            items: objectSchema({
              label: stringSchema('Label.'),
              description: stringSchema('Detail.'),
              recommended: booleanSchema('Preselect recommended.'),
            }, ['label']),
          },
        }, ['question']),
      },
      advisoryCouncil: { type: 'object', additionalProperties: true },
    }, ['questions']),
    outputSchema: objectSchema({
      status: stringSchema('Always ok.', { enum: ['ok'] }),
      surfaced: booleanSchema('Card surfaced.'),
      questionCount: numberSchema('Question count.'),
      nextStep: stringSchema('End turn and wait.'),
    }, ['status', 'surfaced', 'questionCount', 'nextStep']),
  },
  [MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TARGETS]: {
    name: MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TARGETS,
    description: 'List owner/participant servers, sessions, and 5h/7d quotas (selfServer + peers); defaults to caller project.',
    inputSchema: objectSchema({
      project: stringSchema('Project filter.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_PROJECT_CHARS }),
      sameProjectOnly: booleanSchema('Same project only (default true).'),
      server: stringSchema('Server id/name.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_SERVER_CHARS }),
      includeOffline: booleanSchema('Include offline (default true).'),
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      sameProjectOnly: booleanSchema('Whether project filtering applied.'),
      selfServer: { type: 'object', description: 'Caller server quota summary.', additionalProperties: true },
      servers: { type: 'array', description: 'Authorized servers, sessions, and quotas.', items: { type: 'object', additionalProperties: true } },
    }, ['status', 'servers']),
  },
  [MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TASKS]: {
    name: MEMORY_MCP_TOOL_NAMES.COLLAB_LIST_TASKS,
    description: 'List task summaries across owner/participant servers (default self+remote, caller project).',
    inputSchema: objectSchema({
      project: stringSchema('Project filter.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_PROJECT_CHARS }),
      sameProjectOnly: booleanSchema('Same project only (default true).'),
      includeSelf: booleanSchema('Include self (default true).'),
      server: stringSchema('Server id/name.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_SERVER_CHARS }),
      taskStatus: stringSchema('Status (default open).', { enum: ['open', 'all'] }),
      limit: numberSchema(`Limit (1..${COLLAB_LIMITS.MAX_TASK_LIMIT}).`, { minimum: 1, maximum: COLLAB_LIMITS.MAX_TASK_LIMIT }),
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      sameProjectOnly: booleanSchema('Filtered.'),
      tasks: { type: 'array', description: 'Tasks.', items: { type: 'object', additionalProperties: true } },
    }, ['status', 'tasks']),
  },
  [MEMORY_MCP_TOOL_NAMES.COLLAB_GET_TASK]: {
    name: MEMORY_MCP_TOOL_NAMES.COLLAB_GET_TASK,
    description: 'Read full brief, checklist, audit & workspace for an authorized task (DB fallback offline).',
    inputSchema: objectSchema({
      taskId: stringSchema('Task id.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_ID_CHARS }),
      server: stringSchema('Server id/name.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_SERVER_CHARS }),
    }, ['taskId']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      task: { type: 'object', description: 'Task detail.', additionalProperties: true },
    }, ['status', 'task']),
  },
  [MEMORY_MCP_TOOL_NAMES.COLLAB_SEND]: {
    name: MEMORY_MCP_TOOL_NAMES.COLLAB_SEND,
    description: 'Send cross-machine message to an owner/participant FULL server session.',
    inputSchema: objectSchema({
      targetServer: stringSchema('Target serverId or name.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_SERVER_CHARS }),
      message: stringSchema('Message body (<=32 KiB).', { minLength: 1 }),
      targetSession: stringSchema('Target session; omitted resolves Brain.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_SESSION_CHARS }),
      project: stringSchema('Project hint (defaults to caller).', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_PROJECT_CHARS }),
      correlationId: stringSchema('Thread correlation id.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_ID_CHARS }),
      replyToMessageId: stringSchema('Reply parent message id.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_ID_CHARS }),
      idempotencyKey: stringSchema('Deduplication key.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_ID_CHARS }),
      files: {
        type: 'array',
        description: `Local files to relay (<= ${COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE}).`,
        items: stringSchema('Local file path.', { minLength: 1 }),
        maxItems: COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE,
      },
    }, ['targetServer', 'message']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      deliveryStatus: stringSchema('Outcome.', { enum: [COLLAB_SEND_OUTCOMES.DISPATCHED, COLLAB_SEND_OUTCOMES.QUEUED_OFFLINE] }),
      messageId: stringSchema('Message id.'),
      correlationId: stringSchema('Correlation id.'),
      toServerId: stringSchema('Target server id.'),
      toSession: stringSchema('Target session.'),
      deduplicated: booleanSchema('True when deduplicated.'),
      relayedAttachments: { type: 'array', description: 'Relayed files.' },
      failedAttachments: { type: 'array', description: 'Failed files.' },
    }, ['status', 'deliveryStatus', 'messageId', 'correlationId', 'toServerId', 'toSession']),
  },
  [MEMORY_MCP_TOOL_NAMES.COLLAB_SESSION_HISTORY]: {
    name: MEMORY_MCP_TOOL_NAMES.COLLAB_SESSION_HISTORY,
    description: 'Read history from an owner/participant FULL server session (targetServer or targetServerId required).',
    inputSchema: objectSchema({
      targetServer: stringSchema('Target serverId or name.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_SERVER_CHARS }),
      targetServerId: stringSchema('Exact serverId.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_SERVER_CHARS }),
      targetSession: stringSchema('Target session; omitted resolves Brain.', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_SESSION_CHARS }),
      project: stringSchema('Project hint (defaults to caller).', { minLength: 1, maxLength: COLLAB_LIMITS.MAX_PROJECT_CHARS }),
      kind: stringSchema('text (default), summary, or tool.', { enum: [...SESSION_HISTORY_KINDS] }),
      limit: { type: 'integer', minimum: 1, maximum: COLLAB_LIMITS.MAX_HISTORY_LIMIT, description: `Max items (1..${COLLAB_LIMITS.MAX_HISTORY_LIMIT}, default ${COLLAB_LIMITS.DEFAULT_HISTORY_LIMIT}).` },
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      targetServerId: stringSchema('Server id.'),
      targetServerName: stringSchema('Server name.'),
      sessionName: stringSchema('Session.'),
      kind: stringSchema('Kind.', { enum: [...SESSION_HISTORY_KINDS] }),
      requested: numberSchema('Requested.'),
      count: numberSchema('Count.'),
      truncated: booleanSchema('Truncated.'),
      messages: { type: 'array', description: 'Messages.', items: { type: 'object', additionalProperties: true } },
      items: { type: 'array', description: 'Summaries.', items: { type: 'object', additionalProperties: true } },
      events: { type: 'array', description: 'Events.', items: { type: 'object', additionalProperties: true } },
    }, ['status', 'targetServerId', 'targetServerName', 'sessionName', 'kind', 'requested', 'count']),
  },
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_LIST]: {
    name: MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_LIST,
    description: 'List @agents (default: own subs + same-project mains; includeExternal=true lists others).',
    inputSchema: objectSchema({
      includeCandidates: booleanSchema('Candidates.'),
      includeExternal: booleanSchema('External.'),
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      agents: { type: 'array', description: 'Agents.', items: { type: 'object', additionalProperties: true } },
      candidates: { type: 'object', description: 'Candidates.', additionalProperties: true },
    }, ['status', 'agents']),
  },
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_ADD]: {
    name: MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_ADD,
    description: 'Pin own sub or same-project main; others trigger human approval (202 pendingApproval).',
    inputSchema: objectSchema({
      targetSessionKey: stringSchema('Key.', { minLength: 1, maxLength: QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS }),
      targetSession: stringSchema('Key alias.', { minLength: 1, maxLength: QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS }),
      targetServerId: stringSchema('Server id.', { minLength: 1, maxLength: QUICK_COLLAB_LIMITS.MAX_SERVER_ID_CHARS }),
      customAlias: stringSchema('Alias.', { maxLength: QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS }),
      reason: stringSchema('Reason.', { maxLength: 240 }),
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      agent: { type: 'object', description: 'Agent.', additionalProperties: true },
      duplicated: booleanSchema('Existed.'),
      count: numberSchema('Count.'),
      pendingApproval: booleanSchema('Pending.'),
      approval: { type: 'object', description: 'Card.', additionalProperties: true },
      message: stringSchema('Note.'),
    }, ['status']),
  },
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_REMOVE]: {
    name: MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_REMOVE,
    description: 'Unpin @agent by id, session, or alias.',
    inputSchema: objectSchema({
      agentId: stringSchema('Row id.', { minLength: 1, maxLength: 128 }),
      targetServerId: stringSchema('Server id.', { minLength: 1, maxLength: QUICK_COLLAB_LIMITS.MAX_SERVER_ID_CHARS }),
      targetSessionKey: stringSchema('Session key.', { minLength: 1, maxLength: QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS }),
      alias: stringSchema('Alias.', { minLength: 1, maxLength: QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS }),
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      id: stringSchema('Id.'),
      removedAlias: stringSchema('Alias.'),
      count: numberSchema('Count.'),
    }, ['status', 'id', 'count']),
  },
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_SEND]: {
    name: MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_SEND,
    description: 'Collab send (files/all/council/wakeHostOnReply/threadId/closeThread).',
    inputSchema: objectSchema({
      targetServerId: stringSchema('Server id.', { minLength: 1, maxLength: QUICK_COLLAB_LIMITS.MAX_SERVER_ID_CHARS }),
      targetSessionKey: stringSchema('Session/sub key.', { minLength: 1, maxLength: QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS }),
      message: stringSchema('Body (<=32 KiB).', { minLength: 1 }),
      files: {
        type: 'array',
        description: `Local files to relay (<= ${COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE}).`,
        items: stringSchema('Local file path.', { minLength: 1 }),
        maxItems: COLLAB_ATTACHMENT_RELAY_LIMITS.MAX_FILES_PER_MESSAGE,
      },
      alias: stringSchema('Alias.', { maxLength: QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS }),
      all: booleanSchema('Broadcast to roster.'),
      council: booleanSchema('Broadcast to council.'),
      wakeHostOnReply: booleanSchema('Fan-in wake host.'),
      threadId: stringSchema('Thread id.', { minLength: 1, maxLength: 128 }),
      closeThread: booleanSchema('Close thread.'),
    }),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      correlationId: stringSchema('Correlation id.'),
      messageId: stringSchema('Message id.'),
      threadId: stringSchema('Thread id.'),
      batchId: stringSchema('Batch id.'),
      deliveryStatus: stringSchema('Outcome.', { enum: ['delivered', 'queued', 'failed'] }),
      closed: booleanSchema('Thread closed.'),
    }, ['status']),
  },
  [MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_VOTE]: {
    name: MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_VOTE,
    description: 'Group vote (default blind|public); real reason, oppose real flaw.',
    inputSchema: objectSchema({
      action: stringSchema(QUICK_COLLAB_VOTE_ACTIONS.join('|'), { enum: [...QUICK_COLLAB_VOTE_ACTIONS] }),
      question: stringSchema('Question.'),
      options: { type: 'array', description: '2-8 neutral choices.', items: { type: 'string' } },
      visibility: stringSchema('blind|public.', { enum: [...QUICK_COLLAB_VOTE_VISIBILITIES] }),
      reviewKind: stringSchema('general|council.', { enum: [...ADVISORY_COUNCIL_REVIEW_KINDS] }),
      decisionSummary: stringSchema('Compact council summary.'),
      objectiveAnchor: stringSchema('Council facts/criteria.'),
      timeoutSec: numberSchema(`Auto-close sec (${ADVISORY_COUNCIL_MIN_TIMEOUT_SEC}-${ADVISORY_COUNCIL_MAX_TIMEOUT_SEC}).`),
      threadId: stringSchema('Thread id.'),
      includeHost: booleanSchema('Include host in quorum.'),
      voteId: stringSchema('Vote id.'),
      optionIndex: numberSchema('0-based choice.'),
      reason: stringSchema('Required cast rationale (no "ok"/agree).'),
    }, ['action']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      vote: { type: 'object', additionalProperties: true, description: 'Vote record.' },
    }, ['status', 'vote']),
  },
  [MEMORY_MCP_TOOL_NAMES.ADVISORY_COUNCIL_MANAGE]: {
    name: MEMORY_MCP_TOOL_NAMES.ADVISORY_COUNCIL_MANAGE,
    description: `Brain-only: manage 0-${ADVISORY_COUNCIL_MAX_ADVISORS} pinned advisors.`,
    inputSchema: objectSchema({
      action: stringSchema(ADVISORY_COUNCIL_ACTIONS.join('|'), { enum: [...ADVISORY_COUNCIL_ACTIONS] }),
      templateId: stringSchema('Template id.'),
      slots: { type: 'array', description: `0-${ADVISORY_COUNCIL_MAX_ADVISORS} advisor slots.`, items: { type: 'object', additionalProperties: true } },
      slotId: stringSchema('Slot id to remove.'),
      sharedIdentity: stringSchema('Shared council identity.'),
      roleGuidance: stringSchema('Advisor individual identity.'),
    }, ['action']),
    outputSchema: objectSchema({
      status: stringSchema('ok.', { enum: ['ok'] }),
      templates: { type: 'array', items: { type: 'object', additionalProperties: true } },
      config: { type: 'object', additionalProperties: true },
      reusedSlots: { type: 'array', items: { type: 'string' } },
      createdSlots: { type: 'array', items: { type: 'string' } },
      removedSlots: { type: 'array', items: { type: 'string' } },
      rosterSynced: booleanSchema('True if all active advisors joined Quick-Collab.'),
      rosterErrors: { type: 'array', items: { type: 'string' } },
    }, ['status']),
  },
};

export const VOICE_HOTWORDS_MCP_TOOL_CONTRACTS = Object.freeze({
  [VOICE_HOTWORDS_MCP_TOOLS.GET]: {
    name: VOICE_HOTWORDS_MCP_TOOLS.GET,
    description: 'Read synced voice ASR hotwords; project scope binds strictly to caller context.',
    inputSchema: objectSchema({
      scope: stringSchema('Target scope (default all).', { enum: ['all', 'project', 'user'] }),
    }),
    outputSchema: objectSchema({
      status: stringSchema('Always ok on success.', { enum: ['ok'] }),
      scope: stringSchema('Returned scope.', { enum: ['all', 'project', 'user'] }),
    }, ['status', 'scope']),
  },
  [VOICE_HOTWORDS_MCP_TOOLS.SET]: {
    name: VOICE_HOTWORDS_MCP_TOOLS.SET,
    description: 'Write or merge synced voice ASR hotwords (supports plain terms and "wrong => right" aliases; project binds to caller).',
    inputSchema: objectSchema({
      scope: stringSchema('Target scope.', { enum: ['project', 'user'] }),
      raw: stringSchema('Newline-separated terms/aliases; empty with replace clears.', { maxLength: VOICE_HOTWORDS_MAX_RAW_CHARS }),
      entries: {
        type: 'array',
        description: 'Alternative array of terms/aliases; empty with replace clears.',
        items: stringSchema('Single term or "wrong => right" alias.', { maxLength: VOICE_HOTWORDS_MAX_TERM_CHARS * 3 }),
        maxItems: VOICE_HOTWORDS_MAX_ENTRIES,
      },
      mode: stringSchema('Default merge; replace overwrites.', { enum: ['merge', 'replace'] }),
    }, ['scope']),
    outputSchema: objectSchema({
      status: stringSchema('Always ok on success.', { enum: ['ok'] }),
      scope: stringSchema('Written scope.', { enum: ['project', 'user'] }),
      mode: stringSchema('Applied mode.', { enum: ['merge', 'replace'] }),
    }, ['status', 'scope', 'mode']),
  },
} as const);

export interface MemoryMcpErrorResult extends Record<string, unknown> {
  status: 'error';
  reason: MCPErrorReason;
  message?: string;
  recoverable: boolean;
  retryAfterMs?: number;
  retryAt?: number;
}

export interface MemoryMcpDisabledResult extends Record<string, unknown> {
  status: 'disabled';
  reason: typeof MCP_ERROR_REASONS.FEATURE_DISABLED;
  disabledFlag: string;
  message?: string;
  recoverable: true;
}

export function buildMcpErrorResult(reason: MCPErrorReason, message?: string, details?: { retryAfterMs?: number; retryAt?: number }): MemoryMcpErrorResult {
  return {
    status: 'error',
    reason,
    ...(message ? { message } : {}),
    recoverable: isRecoverableMcpErrorReason(reason),
    ...(details?.retryAfterMs !== undefined ? { retryAfterMs: details.retryAfterMs } : {}),
    ...(details?.retryAt !== undefined ? { retryAt: details.retryAt } : {}),
  };
}

export function buildMcpDisabledResult<T extends Record<string, unknown> = Record<string, never>>(
  disabledFlag: string,
  extra?: T,
): MemoryMcpDisabledResult & T {
  return {
    status: 'disabled',
    reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
    disabledFlag,
    recoverable: true,
    ...(extra ?? {} as T),
  };
}

export function stripForbiddenMcpArgs(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (FORBIDDEN_ARG_SET.has(key)) continue;
    out[key] = value;
  }
  return out;
}

export function pickAllowedMcpArgs(input: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  const stripped = stripForbiddenMcpArgs(input);
  const allowed = new Set(allowedKeys);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stripped)) {
    if (allowed.has(key)) out[key] = value;
  }
  return out;
}
