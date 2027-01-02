import { isIncognitoSessionName } from '../../shared/session-incognito-context.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';
import { SESSION_INCOGNITO_MEMORY_DISABLED } from '../../shared/session-incognito-types.js';
import { resolveTaskPairTitleTurn } from './task-pair-title-authority.js';
import { installMcpErrorResultBoundary } from './mcp-error-result-boundary.js';
import { TASK_PAIR_LEGACY_TOOL_HOOK_PATH } from '../../shared/task-pair.js';
import { SEND_COMMAND_ERRORS, SEND_COMMAND_HOOK_PATH } from '../../shared/send-command-mode.js';
import type { SessionCloseResult } from '../../shared/session-close.js';
import { stat } from 'node:fs/promises';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createIdempotentShutdown, installMcpStdioLifecycle,
  IMCODES_MCP_PARENT_PID_ENV, IMCODES_MEMORY_MCP_BACKEND_ENV,
  MCP_PROCESS_START_PARENT_PID } from './mcp-stdio-lifecycle.js';
import { HookAuthorityUnavailableError, resolveHookAuthority, resolveLiveHookPort } from './hook-port.js';
import {
  HookRateLimitError,
  createResourceOwnerHookWithEpochRefresh,
  createSessionCronAuthorityLoader,
  createSessionSharedMachineAuthorityLoader,
  createSessionSharedMachineAuthorityRefresher,
  createSessionTurnAuthorityStateLoader,
  SHARED_MACHINE_AUTHORITY_REQUEST_TIMEOUT_MS,
  postHookSend,
  sharedMachineAuthorityFromHookResponse,
  turnAuthorityStateFromHookResponse,
} from './shared-machine-authority.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import { AMBIGUOUS_PARTICIPANT_ACTOR } from './sender-participant-turn.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../shared/memory-mcp-server-name.js';
import { MEMORY_MCP_SERVER_INSTRUCTIONS } from '../../shared/mcp-tool-distribution.js';
import {
  MemoryMcpCallerEnvError,
  parseMcpRuntimeCallerFromEnv,
  type McpRuntimeCaller,
} from './memory-mcp-caller.js';
import {
  registerAliasMcpTools,
  registerMemoryMcpTools,
  type AliasMcpToolDeps,
  type MemoryMcpToolDeps,
} from './memory-mcp-tools.js';
import { registerMessagePinMcpTools, type MessagePinMcpToolDeps } from './message-pin-mcp-tools.js';
import { registerDeliverableMcpTools, type DeliverableMcpToolDeps } from './deliverable-mcp-tools.js';
import { registerRecentTopicMcpTools, type RecentTopicMcpToolDeps } from './recent-topic-mcp-tools.js';
import { registerWorkReportMcpTools, type WorkReportMcpToolDeps } from './work-report-mcp-tools.js';
import { registerWorkPlanMcpTools, type WorkPlanMcpToolDeps } from './work-plan-mcp-tools.js';
import { registerVoiceHotwordsMcpTools, type VoiceHotwordsMcpToolDeps } from './voice-hotwords-mcp-tools.js';
import {
  registerLocalPreviewBookmarksMcpTools,
  type LocalPreviewBookmarksMcpToolDeps,
} from './local-preview-bookmarks-mcp-tools.js';
import {
  registerMiniAppsMcpTools,
  type MiniAppsMcpToolDeps,
} from './mini-apps/mcp-tools.js';
import { registerMobileAssistantMcpTools, type MobileAssistantMcpToolDeps } from './mobile-assistant-mcp.js';
import { registerOrgUnitsMcpTool, type OrgUnitsMcpToolDeps } from './org-units-mcp.js';
import {
  registerImportantMemoryMcpTool,
  IMPORTANT_MEMORY_MUTATION_HOOK_PATH,
  type ImportantMemoryMcpToolDeps,
} from './important-memory-mcp.js';
import { getLocalOrgUnitsSnapshot } from './org-units-local-store.js';
import { resolveOrgUnitAncestorChain, resolveSessionOrgUnitId } from '../../shared/org-units.js';
import { registerSupervisionMcpTools, type SupervisionMcpToolDeps } from './supervision-mcp-tools.js';
import { createSupervisionMcpToolDeps } from './supervision-registry-port.js';
import { createDaemonMachineToolDeps } from './machine-mcp-deps.js';
import { MACHINE_HTTP_CLIENT_BUFFER_MS, MACHINE_HTTP_CLIENT_MAX_DEADLINE_MS } from './machine-exec-client.js';
import { createDaemonCloudDocsToolDeps } from './cloud-docs-mcp-deps.js';
import {
  SHARED_MACHINE_AUTHORITY_ACTOR_KIND,
  SHARED_MACHINE_AUTHORITY_HOOK_PATH,
  SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR,
} from '../../shared/shared-machine-authority.js';
import { loadStore, type SessionRecord } from '../store/session-store.js';
import { DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR } from './memory-mcp-error-codes.js';
import { isDaemonCapabilityAdvertised } from './server-link.js';
import { EXECUTION_CLONE_CAPABILITY_V1 } from '../../shared/execution-clone.js';
import { resolveExecutionCloneLimitsForParentRun } from './execution-clone-limits-resolver.js';
import type { SessionCreateResult, SessionRenameResult } from '../../shared/session-mcp-control.js';
import {
  registerCapabilityMcpTools,
  type CapabilityRuntimeIdentity,
} from './capability-mcp-tools.js';
import { listAgentMcp, searchAgentMcpRegistry } from './agent-mcp.js';
import { createServerCapabilityService } from '../capability/server-capability-service.js';
import { activateCapabilitySkill } from '../capability/capability-skill-activation.js';
import {
  CAPABILITY_ERROR,
  type CapabilityErrorResult,
} from '../../shared/capability-management.js';
import { cloneExtraPreservingSymbols, readAbortSignalSafely, registerMcpToolDiscovery } from './mcp-tool-discovery.js';
import { createRemoteMcpExtensionsClient, type RemoteMcpExtensionsClient } from './mcp-extensions-client.js';
import { isMemoryScope, validateMemoryScopeIdentity } from '../../shared/memory-scope.js';
import { ADVISORY_COUNCIL_HOOK_PATH } from '../../shared/advisory-council.js';
import { ORG_UNIT_PROVISION_HOOK_PATH } from '../../shared/org-units.js';
import type { ContextNamespace } from '../../shared/context-types.js';
import {
  MEMORY_MCP_SEND_DELIVERY_MODES,
  MEMORY_MCP_SESSION_RESTART_HOOK_PATH,
  MEMORY_MCP_SESSION_RESTART_BATCH_HOOK_PATH,
  MEMORY_MCP_SESSION_CLOSE_HOOK_PATH,
  MEMORY_MCP_SESSION_RENAME_HOOK_PATH,
  MEMORY_MCP_SESSION_PIN_HOOK_PATH,
  MEMORY_MCP_SESSION_CREATE_HOOK_PATH,
  MEMORY_MCP_SESSION_MODEL_LIST_HOOK_PATH,
  MEMORY_MCP_SESSION_MODEL_SET_HOOK_PATH,
  MEMORY_MCP_TOOL_NAMES,
  RETIRED_MEMORY_MCP_TOOL_NAMES,
  RETIRED_SUPERVISION_MCP_TOOL_NAMES,
} from '../../shared/memory-mcp-contracts.js';
import { MEMORY_MCP_ENV_KEYS } from '../../shared/memory-mcp-env.js';
import { parseMcpToolCatalogMode, type McpToolCatalogMode } from '../../shared/mcp-tool-discovery.js';
import { MemoryMcpResourceGuard } from './memory-mcp-resource-guard.js';
import {
  MCP_RESOURCE_PREFIX,
  TASK_ADMISSION,
  TASK_ADMISSION_HOOK_PATH,
  TASK_ADMISSION_OPERATION,
  TASK_ADMISSION_STALE_RUNTIME_ERROR,
  MEMORY_MCP_WATCHDOG,
  sessionResourceLifetimeFromEnv,
} from '../../shared/session-resource-lifecycle.js';
import {
  registerMcpProcessResource,
  releaseSessionResource,
  sessionResourceOwnerFromEnv,
} from './session-resource-service.js';
import type { SessionResourceOwner } from './session-resource-registry.js';
import { EMBEDDING_MODEL_RSS_BUDGET_BYTES } from '../../shared/embedding-config.js';
import {
  MEMORY_MCP_DAEMON_RPC_PATH,
  type MemoryMcpDaemonToolName,
} from '../../shared/memory-mcp-daemon-rpc.js';
import { getSessionRuntimeType } from '../../shared/agent-types.js';
import { enqueueDurableResend, recipientFromSessionRecord } from './transport-resend-queue.js';
import { getTransportQueueStore } from './transport-queue-store.js';
import {
  createSupervisorDefaultsExecutionPoolDeps,
  registerExecutionPoolMcpTools,
  type ExecutionPoolMcpToolDeps,
  type ExecutionPoolTurnAccess,
} from './execution-pool-mcp-tools.js';
import {
  EXECUTION_POOL_DAEMON_RPC_PATH,
  EXECUTION_POOL_SDKS_HOOK_PATH,
  type ExecutionPoolDaemonRpcToolName,
} from '../../shared/execution-pool-mcp.js';
import { registerP2pMcpTools, type P2pMcpToolDeps } from './p2p-mcp-tools.js';
import { P2P_DAEMON_RPC_PATH, type P2pMcpToolName } from '../../shared/p2p-mcp-tools.js';
import { probeExecutionPoolSdks, type ExecutionPoolSdkProbeResult } from './sdk-execution-pool-probe.js';
import { fileTransferMcpTimeoutMs } from '../../shared/transport/file-transfer.js';
import { MCP_TOOL_DISCOVERY_NAME } from '../../shared/mcp-tool-discovery.js';
import {
  COMPUTER_USE_MIN_TIMEOUT_MS,
  COMPUTER_USE_MULTI_MACHINE_DEFAULT_CONCURRENCY,
  COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY,
  COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS,
  computerUseDefaultTimeoutMs,
  computerUseMaxTimeoutMs,
  isComputerUseTool,
} from '../../shared/computer-use.js';
import {
  REMOTE_EXEC_DEFAULT_TIMEOUT_MS,
  REMOTE_EXEC_MAX_TIMEOUT_MS,
  REMOTE_EXEC_MIN_TIMEOUT_MS,
} from '../../shared/remote-exec.js';
import { HOOK_SESSION_CREDENTIAL_ENV, envWithoutAmbientHookCredential } from '../../shared/hook-session-credential.js';
import {
  PARTICIPANT_TURN_TOOL_REFUSAL,
  isToolAllowedInParticipantTurn,
} from '../../shared/participant-turn-tool-policy.js';

export interface MemoryMcpServerOptions {
  env?: Record<string, string | undefined>;
  toolDeps?: MemoryMcpToolDeps;
  messagePinToolDeps?: MessagePinMcpToolDeps;
  /** Injected by tests; production binds the real registry. */
  supervisionToolDeps?: SupervisionMcpToolDeps;
  executionPoolToolDeps?: ExecutionPoolMcpToolDeps;
  p2pToolDeps?: P2pMcpToolDeps;
  resourceGuard?: MemoryMcpResourceGuard;
  /** Tools this connection never publishes (see resolveTaskPairWithheldMcpTools). */
  withheldTools?: readonly string[];
  remoteMcpExtensions?: RemoteMcpExtensionsClient;
}

export interface MemoryMcpServerCatalogOptions {
  toolCatalogMode?: McpToolCatalogMode;
  resourceGuard?: MemoryMcpResourceGuard;
  daemonAdmissionEnabled?: boolean;
  daemonAdmissionOwner?: SessionResourceOwner | null;
  withheldTools?: readonly string[];
  verifyDispatchIdentity?: () => void | Promise<void>;
  remoteMcpExtensions?: RemoteMcpExtensionsClient;
  resolveActorUserId?: () => string | undefined;
}

/** Narrow daemon-bridge seams used to make transient hook outages deterministic in tests. */
export interface MemoryMcpDaemonBridgeDeps {
  resolveHookPort?: typeof resolveLiveHookPort;
  /** Owner-verified hook resolution. Preferred over `resolveHookPort` wherever
   *  the failure must be ATTRIBUTED (hook missing vs. stale vs. unreadable)
   *  rather than collapsed into a single falsy port. */
  resolveHookAuthority?: typeof resolveHookAuthority;
  enqueueTransportResend?: typeof enqueueDurableResend;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  /** Session hook credential for daemon-hosted transports lacking process env credentials. */
  hookCredential?: string | (() => string | undefined);
}

const MEMORY_MCP_DEFAULT_MAX_CONCURRENT = 8;

export function mergeOrgUnitsToolDeps(
  rawOrgUnitsToolDeps: OrgUnitsMcpToolDeps | undefined,
  sharedAuthorityOptions: {
    loadSharedMachineAuthority?: () => Promise<string | null>;
    refreshSharedMachineAuthority?: NonNullable<OrgUnitsMcpToolDeps['orgUnitsClientOptions']>['refreshSharedMachineAuthority'];
  },
): OrgUnitsMcpToolDeps {
  const mergedClientOptions = {
    ...(sharedAuthorityOptions.loadSharedMachineAuthority ? { loadSharedMachineAuthority: sharedAuthorityOptions.loadSharedMachineAuthority } : {}),
    ...(sharedAuthorityOptions.refreshSharedMachineAuthority ? { refreshSharedMachineAuthority: sharedAuthorityOptions.refreshSharedMachineAuthority } : {}),
    ...(rawOrgUnitsToolDeps?.orgUnitsClientOptions ?? {}),
  };
  return {
    ...(rawOrgUnitsToolDeps ?? {}),
    ...(Object.keys(mergedClientOptions).length > 0 ? { orgUnitsClientOptions: mergedClientOptions } : {}),
  };
}
// The semantic-search path starts both the embedding and context-store workers
// after the stdio server baseline is measured. Budget the model explicitly and
// leave room for the second worker, SQLite/native allocations, and result data.
// The old model-only 768 MiB allowance made a healthy first search kill MCP.
const MEMORY_MCP_NON_MODEL_RSS_HEADROOM_BYTES = 512 * 1024 * 1024;
const MEMORY_MCP_DEFAULT_RSS_HEADROOM_BYTES =
  EMBEDDING_MODEL_RSS_BUDGET_BYTES + MEMORY_MCP_NON_MODEL_RSS_HEADROOM_BYTES;
const MEMORY_MCP_DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const MACHINE_MCP_TIMEOUT_HEADROOM_MS = 60_000;

/**
 * Compute per-invocation resource-guard timeout override for long-running
 * machine operations (`send_file_to_machine`, `fetch_file_from_machine`,
 * `exec_remote`, `computer_use_call`) so they are not cut off at the ordinary
 * 120s MCP guard timeout.
 */
export async function resolveOperationGuardTimeoutMs(
  name: string,
  args: unknown[],
  defaultRequestTimeoutMs = MEMORY_MCP_DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<number | undefined> {
  const input = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
    ? (args[0] as Record<string, unknown>)
    : undefined;
  if (name === MCP_TOOL_DISCOVERY_NAME) {
    // Only extend guard timeout when mcp_tool_search is invoking a valid
    // exact fallbackCall for a long-running machine tool; ordinary searches stay
    // on the default MCP request timeout.
    const query = typeof input?.query === 'string' ? input.query.trim().toLowerCase() : '';
    const activate = input?.activate;
    const fallback = input?.fallbackCall;
    if (activate !== false && fallback && typeof fallback === 'object' && !Array.isArray(fallback)) {
      const fb = fallback as Record<string, unknown>;
      const fbKeys = Object.keys(fb);
      const fbName = typeof fb.name === 'string' ? fb.name.trim() : '';
      const fbArgs = fb.arguments === undefined ? {} : fb.arguments;
      if (
        fbName
        && fbName !== MCP_TOOL_DISCOVERY_NAME
        && query === fbName.toLowerCase()
        && fbKeys.includes('name')
        && !fbKeys.some((k) => k !== 'name' && k !== 'arguments')
        && fbArgs !== null
        && typeof fbArgs === 'object'
        && !Array.isArray(fbArgs)
      ) {
        return resolveOperationGuardTimeoutMs(fbName, [fbArgs], defaultRequestTimeoutMs);
      }
    }
    return undefined;
  }
  if (name === MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE
    || name === MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE) {
    const sourcePath = input?.sourcePath;
    if (name === MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE && typeof sourcePath === 'string') {
      const size = await stat(sourcePath).then((value) => value.size).catch(() => undefined);
      return fileTransferMcpTimeoutMs(size);
    }
    return fileTransferMcpTimeoutMs();
  }
  if (name === MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE) {
    const rawTimeout = typeof input?.timeoutMs === 'number' && Number.isInteger(input.timeoutMs)
      ? input.timeoutMs
      : REMOTE_EXEC_DEFAULT_TIMEOUT_MS;
    const effective = Math.min(Math.max(rawTimeout, REMOTE_EXEC_MIN_TIMEOUT_MS), REMOTE_EXEC_MAX_TIMEOUT_MS);
    return Math.min(
      Math.max(effective + MACHINE_MCP_TIMEOUT_HEADROOM_MS, defaultRequestTimeoutMs),
      REMOTE_EXEC_MAX_TIMEOUT_MS + MACHINE_MCP_TIMEOUT_HEADROOM_MS,
    );
  }
  if (name === MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL) {
    const tool = input?.tool;
    if (!isComputerUseTool(tool)) return undefined;
    const rawTimeout = typeof input?.timeoutMs === 'number' && Number.isInteger(input.timeoutMs)
      ? input.timeoutMs
      : computerUseDefaultTimeoutMs(tool);
    const maxForTool = computerUseMaxTimeoutMs(tool);
    const effective = Math.min(Math.max(rawTimeout, COMPUTER_USE_MIN_TIMEOUT_MS), maxForTool);
    const machinesArg = Array.isArray(input?.machines) ? input.machines : undefined;
    const isBatch = machinesArg !== undefined;
    const targetCount = machinesArg
      ? Math.min(Math.max(machinesArg.length, 1), COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS)
      : 1;
    const rawConc = typeof input?.maxConcurrency === 'number' && Number.isInteger(input.maxConcurrency)
      ? Math.min(Math.max(input.maxConcurrency, 1), COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY)
      : COMPUTER_USE_MULTI_MACHINE_DEFAULT_CONCURRENCY;
    const waves = isBatch ? Math.ceil(targetCount / Math.min(rawConc, targetCount)) : 1;
    const perTargetBudget = isBatch
      ? Math.min(effective + MACHINE_HTTP_CLIENT_BUFFER_MS, MACHINE_HTTP_CLIENT_MAX_DEADLINE_MS)
      : effective;
    const maxPerTargetBudget = isBatch
      ? Math.min(maxForTool + MACHINE_HTTP_CLIENT_BUFFER_MS, MACHINE_HTTP_CLIENT_MAX_DEADLINE_MS)
      : maxForTool;
    return Math.min(
      Math.max(perTargetBudget * waves + MACHINE_MCP_TIMEOUT_HEADROOM_MS, defaultRequestTimeoutMs),
      maxPerTargetBudget * waves + MACHINE_MCP_TIMEOUT_HEADROOM_MS,
    );
  }
  return undefined;
}

function positiveEnvNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * The embedding worker shares this process' RSS but platform/loader baseline
 * RSS differs substantially. Bound memory growth, rather than comparing the
 * post-search process against an absolute budget smaller than a valid x64
 * baseline plus the model.
 */
export function resolveMemoryMcpMaxRssBytes(
  env: Record<string, string | undefined> = process.env,
  baselineRssBytes = process.memoryUsage().rss,
): number {
  const baseline = Number.isFinite(baselineRssBytes) && baselineRssBytes >= 0
    ? baselineRssBytes
    : 0;
  return positiveEnvNumber(
    env.IMCODES_MEMORY_MCP_MAX_RSS_BYTES,
    baseline + MEMORY_MCP_DEFAULT_RSS_HEADROOM_BYTES,
  );
}

function createDefaultMemoryMcpResourceGuard(
  env: Record<string, string | undefined> = process.env,
  onSustainedCpu?: (details: { cpuRatio: number; strikes: number }) => void,
  onCpuRecovered?: () => void,
): MemoryMcpResourceGuard {
  return new MemoryMcpResourceGuard({
    maxConcurrent: positiveEnvNumber(env.IMCODES_MEMORY_MCP_MAX_CONCURRENT, MEMORY_MCP_DEFAULT_MAX_CONCURRENT),
    maxRssBytes: resolveMemoryMcpMaxRssBytes(env),
    requestTimeoutMs: positiveEnvNumber(env.IMCODES_MEMORY_MCP_REQUEST_TIMEOUT_MS, MEMORY_MCP_DEFAULT_REQUEST_TIMEOUT_MS),
    cpuStrikeLimit: MEMORY_MCP_WATCHDOG.CPU_STRIKE_LIMIT,
    cpuRecoveryWindowLimit: MEMORY_MCP_WATCHDOG.CPU_RECOVERY_WINDOW_LIMIT,
    onSustainedCpu,
    onCpuRecovered,
  });
}

/**
 * Tools whose resource use is ACCOUNTED FOR, never gated.
 *
 * These two are how the supervision control plane hands out work. Putting a
 * memory-pressure check in front of them meant a memory incident made itself
 * both undiagnosable and unfixable: the plane could not dispatch the task to
 * investigate the pressure, because the pressure refused the dispatch. A
 * resource signal is worth recording; it is not a reason to withhold the
 * remedy. Admission is therefore observed and reported, and it never blocks.
 */
const DAEMON_ADMISSION_ACCOUNTED_TOOLS = new Set<string>([
  MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE,
  MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE,
  MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_START,
]);

/** Record-only outcomes. Exported so tests bind to these and never re-spell them. */
export const DAEMON_TASK_ADMISSION_OUTCOME = {
  ACCEPTED: 'accepted',
  PRESSURE_OBSERVED: 'pressure_observed',
  IDENTITY_UNAVAILABLE: 'identity_unavailable',
  UNAVAILABLE: 'unavailable',
} as const;

export type DaemonTaskAdmissionOutcome =
  typeof DAEMON_TASK_ADMISSION_OUTCOME[keyof typeof DAEMON_TASK_ADMISSION_OUTCOME];

/** Test seam: observe what the gate WOULD have done, without it doing anything. */
let daemonTaskAdmissionObserver:
  ((record: { tool: string; outcome: DaemonTaskAdmissionOutcome; detail?: string }) => void) | null = null;

export function __setDaemonTaskAdmissionObserverForTests(
  observer: ((record: { tool: string; outcome: DaemonTaskAdmissionOutcome; detail?: string }) => void) | null,
): void {
  daemonTaskAdmissionObserver = observer;
}

function recordDaemonTaskAdmission(
  tool: string,
  outcome: DaemonTaskAdmissionOutcome,
  detail?: string,
): void {
  daemonTaskAdmissionObserver?.({ tool, outcome, ...(detail ? { detail } : {}) });
  if (outcome === DAEMON_TASK_ADMISSION_OUTCOME.ACCEPTED) return;
  // stderr, because stdout is the MCP protocol channel.
  process.stderr.write(
    `[memory-mcp] task admission ${outcome} for ${tool}${detail ? `: ${detail}` : ''}; proceeding (record-only)\n`,
  );
}

/**
 * Take an admission lease if one is immediately available.
 *
 * One attempt, no retry loop, no throw. The previous implementation polled for
 * five seconds and then threw `daemon_task_memory_budget_rejected` or
 * `daemon_task_memory_budget_queued`, which both refused the call and added up
 * to five seconds of latency to every dispatch. A lease is still taken and
 * released when the daemon grants one, so accounting stays honest whenever it
 * is available; when it is not, the caller proceeds regardless.
 */
async function observeDaemonTaskAdmission(
  tool: string,
  caller: McpRuntimeCaller,
  owner: SessionResourceOwner | null,
): Promise<{ token: string } | null> {
  if (!caller.sessionName || !owner || owner.sessionName !== caller.sessionName) {
    recordDaemonTaskAdmission(tool, DAEMON_TASK_ADMISSION_OUTCOME.IDENTITY_UNAVAILABLE);
    return null;
  }
  try {
    // Report WHICH endpoint-authority failure occurred; the old generic
    // 'no_hook_port' detail could not distinguish "daemon never published" from
    // "record points at a dead/foreign owner".
    const requireAdmissionHookPort = async (operation: string): Promise<number> => {
      const authority = await resolveHookAuthority();
      if (!authority.ok) throw new HookAuthorityUnavailableError(authority.reason, operation, authority.detail);
      return authority.port;
    };
    const postAdmissionHook = createResourceOwnerHookWithEpochRefresh({
      resourceOwner: owner,
      callerSessionName: caller.sessionName,
      requireHookPort: requireAdmissionHookPort,
      hookPath: TASK_ADMISSION_HOOK_PATH,
      timeoutMs: 2_000,
      staleRuntimeError: TASK_ADMISSION_STALE_RUNTIME_ERROR,
      rejectStopped: true,
    });
    const response = await postAdmissionHook({
        operation: TASK_ADMISSION_OPERATION.ACQUIRE,
      });
    if (response.action === TASK_ADMISSION.ACCEPT && typeof response.token === 'string') {
      recordDaemonTaskAdmission(tool, DAEMON_TASK_ADMISSION_OUTCOME.ACCEPTED);
      return { token: response.token };
    }
    // Pressure is real and recorded. It still does not refuse the call.
    recordDaemonTaskAdmission(
      tool, DAEMON_TASK_ADMISSION_OUTCOME.PRESSURE_OBSERVED, String(response.action ?? 'unknown'),
    );
    return null;
  } catch (error) {
    // Even a broken admission hook must not take the control plane with it.
    recordDaemonTaskAdmission(
      tool, DAEMON_TASK_ADMISSION_OUTCOME.UNAVAILABLE,
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

async function releaseDaemonTaskAdmission(
  caller: McpRuntimeCaller,
  owner: SessionResourceOwner | null,
  lease: { token: string } | null,
): Promise<void> {
  if (!lease || !caller.sessionName || !owner) return;
  const requireAdmissionHookPort = async (operation: string): Promise<number> => {
    const authority = await resolveHookAuthority();
    if (!authority.ok) throw new HookAuthorityUnavailableError(authority.reason, operation, authority.detail);
    return authority.port;
  };
  const postAdmissionHook = createResourceOwnerHookWithEpochRefresh({
    resourceOwner: owner,
    callerSessionName: caller.sessionName,
    requireHookPort: requireAdmissionHookPort,
    hookPath: TASK_ADMISSION_HOOK_PATH,
    timeoutMs: 2_000,
    staleRuntimeError: TASK_ADMISSION_STALE_RUNTIME_ERROR,
    rejectStopped: true,
  });
  await postAdmissionHook({
      operation: TASK_ADMISSION_OPERATION.RELEASE,
      token: lease.token,
    }).catch(() => {});
}

function installMemoryMcpResourceGuard(
  server: McpServer,
  caller: McpRuntimeCaller,
  guard: MemoryMcpResourceGuard,
  daemonAdmissionEnabled: boolean,
  daemonAdmissionOwner: SessionResourceOwner | null,
): void {
  const original = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, callback: (...args: unknown[]) => unknown) => {
    const hasInputSchema = Boolean(
      config
      && typeof config === 'object'
      && 'inputSchema' in config
      && (config as { inputSchema?: unknown }).inputSchema !== undefined,
    );
    const guarded = async (...args: unknown[]) => {
      const extraIndex = hasInputSchema ? 1 : 0;
      const rawExtra = args[extraIndex] && typeof args[extraIndex] === 'object' && !Array.isArray(args[extraIndex])
        ? (args[extraIndex] as Record<string, unknown>)
        : undefined;
      const parentSignal = readAbortSignalSafely(rawExtra);
      return guard.run(name, async (guardSignal) => {
        if (isIncognitoSessionName(caller.sessionName)) return { isError: true, content: [{ type: 'text', text: SESSION_INCOGNITO_MEMORY_DISABLED }] };
        const lease = daemonAdmissionEnabled && DAEMON_ADMISSION_ACCOUNTED_TOOLS.has(name)
          ? await observeDaemonTaskAdmission(name, caller, daemonAdmissionOwner)
          : null;
        const nextExtra = cloneExtraPreservingSymbols(rawExtra, { signal: guardSignal });
        const nextArgs = hasInputSchema ? [args[0], nextExtra] : [nextExtra];
        try {
          return await callback(...nextArgs);
        } finally {
          await releaseDaemonTaskAdmission(caller, daemonAdmissionOwner, lease);
        }
      }, await resolveOperationGuardTimeoutMs(name, args, guard.requestTimeoutMs), parentSignal);
    };
    return original(
      name,
      config as Parameters<typeof original>[1],
      guarded as Parameters<typeof original>[2],
    );
  }) as typeof server.registerTool;
}

/**
 * The turn question, answered by the daemon's shared-machine-authority hook (the same source the machine tools use): `required` is true
 * when a participant fed the session. A `required` turn with no usable authority is answered 403, and an unreachable daemon cannot vouch
 * for the turn, so both read as a participant turn.
 */
export function participantTurnFromAuthorityHook(
  postAuthorityHook: () => Promise<Record<string, unknown>>,
): () => Promise<boolean> {
  return async () => {
    try {
      const answer = await postAuthorityHook();
      // Only a successful, explicit owner answer can vouch for this turn. Missing/unknown fields (including version-skewed hook
      // replies) are not evidence of owner origin; the tool gate and every participant projection share this fail-closed answer.
      return answer.ok !== true || answer.required !== false;
    } catch {
      return true;
    }
  };
}

export {
  HookRateLimitError,
  createResourceOwnerHookWithEpochRefresh,
  postHookSend,
  sharedMachineAuthorityFromHookResponse,
};

/**
 * Refuse only exec_remote while the current turn belongs to a shared-session participant (shared/participant-turn-tool-policy.ts).
 * Wraps registration like the resource guard, so EVERY tool of this server passes through it -- a tool registered by any module is
 * covered without changing its original authority checks. Only exec_remote asks the turn per call.
 */
async function resolveCallerKnowledgeScopeContext(
  caller: Parameters<typeof registerImportantMemoryMcpTool>[1],
  participantTurnRequired?: () => Promise<boolean>,
): Promise<{
  sharedSession: boolean;
  userId: string | undefined;
  defaultProjectKey: string | null;
  defaultOrgUnitId: string | null;
  orgUnitAncestorIds: string[];
}> {
  // Evaluate participant/shared-session authority LIVE per tool invocation.
  // Never coerce the async predicate function itself with Boolean(fn).
  const participantTurn = participantTurnRequired
    ? await participantTurnRequired()
    : Boolean(caller.isParticipantTurn);
  const { resolveEffectiveSharedSession } = await import('../../shared/important-memory.js');
  const sharedSession = resolveEffectiveSharedSession({
    participantTurn,
    namespaceScope: caller.namespace?.scope,
  });
  let orgUnitAncestorIds: string[] = [];
  let defaultOrgUnitId: string | null = null;
  try {
    const snap = getLocalOrgUnitsSnapshot();
    const parentSession = await (async () => {
      try {
        if (!caller.sessionName) return null;
        const store = await loadStore();
        return store.sessions[caller.sessionName]?.parentSession?.trim() || null;
      } catch {
        return null;
      }
    })();
    const boundId = snap
      ? resolveSessionOrgUnitId(snap.bindings, {
          serverId: caller.serverId ?? null,
          sessionName: caller.sessionName ?? null,
          parentSession,
          projectKey: caller.projectName ?? null,
          canonicalProjectKey: caller.namespace?.projectId ?? null,
        })
      : null;
    if (snap && boundId) {
      defaultOrgUnitId = boundId;
      orgUnitAncestorIds = resolveOrgUnitAncestorChain(snap.units, boundId).map((u) => u.id);
    }
  } catch {
    // Non-fatal; org units cache may be empty in unit tests.
  }
  return {
    sharedSession,
    userId: caller.userId || undefined,
    defaultProjectKey: caller.namespace?.projectId || caller.projectName || null,
    defaultOrgUnitId,
    orgUnitAncestorIds,
  };
}

function installParticipantTurnGate(server: McpServer, participantTurnRequired: (() => Promise<boolean>) | undefined): void {
  if (!participantTurnRequired) return;
  const original = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, callback: (...args: unknown[]) => unknown) => {
    const gated = async (...args: unknown[]) => {
      if (!isToolAllowedInParticipantTurn(name)) {
        let participantTurn = true;
        try { participantTurn = await participantTurnRequired(); } catch { participantTurn = true; }
        if (participantTurn) {
          const refusal = {
            status: 'error',
            reason: PARTICIPANT_TURN_TOOL_REFUSAL,
            message: `${name} is not available while the turn was started by a shared-session participant; ask the session owner.`,
          };
          return { structuredContent: refusal, content: [{ type: 'text' as const, text: JSON.stringify(refusal) }], isError: true };
        }
      }
      return callback(...args);
    };
    return original(
      name,
      config as Parameters<typeof original>[1],
      gated as Parameters<typeof original>[2],
    );
  }) as typeof server.registerTool;
}

function installDispatchIdentityGate(
  server: McpServer,
  verifyDispatchIdentity: (() => void | Promise<void>) | undefined,
): void {
  if (!verifyDispatchIdentity) return;
  const original = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, callback: (...args: unknown[]) => unknown) => {
    const gated = async (...args: unknown[]) => {
      await verifyDispatchIdentity();
      return callback(...args);
    };
    return original(
      name,
      config as Parameters<typeof original>[1],
      gated as Parameters<typeof original>[2],
    );
  }) as typeof server.registerTool;
}

type ExactStoreMcpToolDeps = MessagePinMcpToolDeps & AliasMcpToolDeps & VoiceHotwordsMcpToolDeps & DeliverableMcpToolDeps & RecentTopicMcpToolDeps & WorkReportMcpToolDeps & WorkPlanMcpToolDeps & MobileAssistantMcpToolDeps;

export function createMemoryMcpServer(
  caller: McpRuntimeCaller,
  toolDeps: MemoryMcpToolDeps = {},
  exactStoreToolDeps: ExactStoreMcpToolDeps = {},
  supervisionToolDeps: SupervisionMcpToolDeps = {},
  catalogOptions: MemoryMcpServerCatalogOptions = {},
  executionPoolToolDeps: ExecutionPoolMcpToolDeps = {},
  p2pToolDeps: P2pMcpToolDeps = {},
): McpServer {
  const server = new McpServer({
    name: IMCODES_MEMORY_MCP_SERVER_NAME,
    version: '0.1.0',
  }, {
    instructions: MEMORY_MCP_SERVER_INSTRUCTIONS,
  });
  installMcpErrorResultBoundary(server);
  if (caller.transport === 'stdio') {
    installMemoryMcpResourceGuard(
      server,
      caller,
      catalogOptions.resourceGuard ?? createDefaultMemoryMcpResourceGuard(),
      catalogOptions.daemonAdmissionEnabled === true,
      catalogOptions.daemonAdmissionOwner ?? null,
    );
  }
  installDispatchIdentityGate(server, catalogOptions.verifyDispatchIdentity);
  installParticipantTurnGate(server, toolDeps.participantTurnRequired);
  const registered = new Map([
    ...registerMemoryMcpTools(server, caller, toolDeps),
    ...registerCapabilityMcpTools(server, caller, toolDeps),
  ]);
  // Exact server-backed stores share this MCP server surface but stay outside
  // the fuzzy-memory contract list and schema firewall.
  const sharedAuthorityOptions = {
    ...(toolDeps.cronOptions?.loadSharedMachineAuthority
      ? { loadSharedMachineAuthority: toolDeps.cronOptions.loadSharedMachineAuthority }
      : {}),
    ...(toolDeps.cronOptions?.refreshSharedMachineAuthority
      ? { refreshSharedMachineAuthority: toolDeps.cronOptions.refreshSharedMachineAuthority }
      : {}),
  };
  const fallbackLoadAuthority = exactStoreToolDeps.clientOptions?.loadSharedMachineAuthority
    ?? toolDeps.cronOptions?.loadSharedMachineAuthority;
  const fallbackRefreshAuthority = exactStoreToolDeps.clientOptions?.refreshSharedMachineAuthority
    ?? toolDeps.cronOptions?.refreshSharedMachineAuthority;
  const mergedWorkReportClientOptions = {
    ...(fallbackLoadAuthority ? { loadSharedMachineAuthority: fallbackLoadAuthority } : {}),
    ...(fallbackRefreshAuthority ? { refreshSharedMachineAuthority: fallbackRefreshAuthority } : {}),
    ...exactStoreToolDeps.workReportClientOptions,
  };
  const mergedWorkPlanClientOptions = {
    ...(fallbackLoadAuthority ? { loadSharedMachineAuthority: fallbackLoadAuthority } : {}),
    ...(fallbackRefreshAuthority ? { refreshSharedMachineAuthority: fallbackRefreshAuthority } : {}),
    ...exactStoreToolDeps.workPlanClientOptions,
  };
  const mergedRecentTopicClientOptions = {
    ...(fallbackLoadAuthority ? { loadSharedMachineAuthority: fallbackLoadAuthority } : {}),
    ...(fallbackRefreshAuthority ? { refreshSharedMachineAuthority: fallbackRefreshAuthority } : {}),
    ...exactStoreToolDeps.recentTopicClientOptions,
  };
  const mergedMobileAssistantClientOptions = {
    ...(fallbackLoadAuthority ? { loadSharedMachineAuthority: fallbackLoadAuthority } : {}),
    ...(fallbackRefreshAuthority ? { refreshSharedMachineAuthority: fallbackRefreshAuthority } : {}),
    ...exactStoreToolDeps.mobileAssistantClientOptions,
  };
  const effectiveExactStoreToolDeps: ExactStoreMcpToolDeps = {
    ...(toolDeps.aliasClientOptions ? { aliasClientOptions: toolDeps.aliasClientOptions } : {}),
    ...(toolDeps.voiceHotwordsClientOptions ? { voiceHotwordsClientOptions: toolDeps.voiceHotwordsClientOptions } : {}),
    ...(Object.keys(sharedAuthorityOptions).length > 0 ? { clientOptions: sharedAuthorityOptions } : {}),
    ...(toolDeps.recentTopicUserTriggeredTurn ? { isUserTriggeredTurn: toolDeps.recentTopicUserTriggeredTurn } : {}),
    ...exactStoreToolDeps,
    ...(Object.keys(mergedWorkReportClientOptions).length > 0
      ? { workReportClientOptions: mergedWorkReportClientOptions }
      : {}),
    ...(Object.keys(mergedWorkPlanClientOptions).length > 0
      ? { workPlanClientOptions: mergedWorkPlanClientOptions }
      : {}),
    ...(Object.keys(mergedRecentTopicClientOptions).length > 0
      ? { recentTopicClientOptions: mergedRecentTopicClientOptions }
      : {}),
    ...(Object.keys(mergedMobileAssistantClientOptions).length > 0
      ? { mobileAssistantClientOptions: mergedMobileAssistantClientOptions }
      : {}),
  };
  for (const [name, tool] of registerAliasMcpTools(server, caller, effectiveExactStoreToolDeps)) registered.set(name, tool);
  for (const [name, tool] of registerMessagePinMcpTools(server, caller, effectiveExactStoreToolDeps)) registered.set(name, tool);
  for (const [name, tool] of registerDeliverableMcpTools(server, caller, effectiveExactStoreToolDeps)) registered.set(name, tool);
  for (const [name, tool] of registerRecentTopicMcpTools(server, caller, effectiveExactStoreToolDeps)) registered.set(name, tool);
  for (const [name, tool] of registerWorkReportMcpTools(server, caller, effectiveExactStoreToolDeps)) registered.set(name, tool);
  for (const [name, tool] of registerWorkPlanMcpTools(server, caller, effectiveExactStoreToolDeps)) registered.set(name, tool);
  for (const [name, tool] of registerVoiceHotwordsMcpTools(server, caller, effectiveExactStoreToolDeps)) registered.set(name, tool);
  for (const [name, tool] of registerLocalPreviewBookmarksMcpTools(server, caller, {
    ...(toolDeps.localPreviewBookmarksClientOptions || Object.keys(sharedAuthorityOptions).length > 0
      ? {
          localPreviewBookmarksClientOptions: {
            ...sharedAuthorityOptions,
            ...toolDeps.localPreviewBookmarksClientOptions,
          },
        }
      : {}),
  } satisfies LocalPreviewBookmarksMcpToolDeps)) registered.set(name, tool);
  for (const [name, tool] of registerMiniAppsMcpTools(server, caller, {
    ...(toolDeps.participantTurnRequired ? { participantTurnRequired: toolDeps.participantTurnRequired } : {}),
    ...(toolDeps.miniAppsToolDeps ? toolDeps.miniAppsToolDeps : {}),
  } satisfies MiniAppsMcpToolDeps)) registered.set(name, tool);
  for (const [name, tool] of registerMobileAssistantMcpTools(server, caller, effectiveExactStoreToolDeps)) registered.set(name, tool);
  const rawOrgUnitsToolDeps = (toolDeps as { orgUnitsToolDeps?: OrgUnitsMcpToolDeps }).orgUnitsToolDeps;
  const mergedOrgUnitsDeps = mergeOrgUnitsToolDeps(rawOrgUnitsToolDeps, sharedAuthorityOptions);
  const resolvedOrgUnitsToolDeps: OrgUnitsMcpToolDeps = {
    ...mergedOrgUnitsDeps,
    provisionDepartment: rawOrgUnitsToolDeps?.provisionDepartment ?? (async (request) => {
      const port = await resolveLiveHookPort();
      if (!port) throw new Error('daemon org-unit provisioning control is unavailable');
      if (!caller.sessionName) throw new Error('provision_department requires a scoped caller');
      try {
        const response = await postHookSend(port, {
          from: caller.sessionName,
          ...request,
        }, ORG_UNIT_PROVISION_HOOK_PATH, caller.sessionName, undefined, true);
        return response as unknown as Record<string, unknown>;
      } catch (hookError) {
        if (hookError instanceof Error && ((hookError as { statusCode?: number }).statusCode === 404 || /status 404\b/u.test(hookError.message))) {
          throw new Error('this daemon does not support provision_department; upgrade the daemon');
        }
        throw hookError;
      }
    }),
  };
  for (const [name, tool] of registerOrgUnitsMcpTool(
    server,
    caller,
    resolvedOrgUnitsToolDeps,
  )) {
    registered.set(name, tool);
  }
  const rawImportantMemoryToolDeps = (toolDeps as { importantMemoryToolDeps?: ImportantMemoryMcpToolDeps }).importantMemoryToolDeps;
  for (const [name, tool] of registerImportantMemoryMcpTool(server, caller, {
    importantMemoryClientOptions: {
      ...sharedAuthorityOptions,
      ...(rawImportantMemoryToolDeps?.importantMemoryClientOptions ?? {}),
      resolveCallContext: rawImportantMemoryToolDeps?.importantMemoryClientOptions?.resolveCallContext
        ?? (() => resolveCallerKnowledgeScopeContext(caller, toolDeps.participantTurnRequired)),
      notifyDaemonMutation: rawImportantMemoryToolDeps?.importantMemoryClientOptions?.notifyDaemonMutation ?? (async (payload) => {
        const port = await resolveLiveHookPort().catch(() => null);
        if (!port || !caller.sessionName) return;
        await postHookSend(
          port,
          payload as unknown as Record<string, unknown>,
          IMPORTANT_MEMORY_MUTATION_HOOK_PATH,
          caller.sessionName,
          3_000,
          false,
        ).catch(() => {});
      }),
    },
  })) {
    registered.set(name, tool);
  }
  // Supervision registry: exact server-backed operations, same separation as
  // alias/message-pin tools -- outside the fuzzy-memory contract + firewall.
  for (const [name, tool] of registerSupervisionMcpTools(server, caller, supervisionToolDeps, toolDeps.legacyToolForwarder)) {
    registered.set(name, tool);
  }
  const hasCustomExecutionPoolPersistence = Boolean(
    executionPoolToolDeps.getDefaults
    || executionPoolToolDeps.getScopedDefaults
    || executionPoolToolDeps.setDefaults
    || executionPoolToolDeps.setDefaultsWithResult
    || executionPoolToolDeps.loadKnowledge
    || executionPoolToolDeps.saveKnowledge,
  );
  const defaultsOptions = {
    loadSharedMachineAuthority: toolDeps.cronOptions?.loadSharedMachineAuthority,
    refreshSharedMachineAuthority: toolDeps.cronOptions?.refreshSharedMachineAuthority,
  };
  const defaultExecutionPoolDeps = createSupervisorDefaultsExecutionPoolDeps(defaultsOptions);
  for (const [name, tool] of registerExecutionPoolMcpTools(server, caller, {
    ...(toolDeps.invokeDaemonExecutionPoolTool && !hasCustomExecutionPoolPersistence
      ? { invokeDaemonTool: toolDeps.invokeDaemonExecutionPoolTool }
      : {}),
    ...(executionPoolToolDeps.getDefaults
      ? {
          getDefaults: executionPoolToolDeps.getDefaults,
          ...(executionPoolToolDeps.getScopedDefaults ? { getScopedDefaults: executionPoolToolDeps.getScopedDefaults } : {}),
        }
      : {
          getDefaults: defaultExecutionPoolDeps.getDefaults,
          getDefaultsMeta: defaultExecutionPoolDeps.getDefaultsMeta,
          getScopedDefaults: executionPoolToolDeps.getScopedDefaults ?? defaultExecutionPoolDeps.getScopedDefaults,
        }),
    ...(executionPoolToolDeps.setDefaults
      ? {
          setDefaults: executionPoolToolDeps.setDefaults,
          ...(executionPoolToolDeps.setDefaultsWithResult ? { setDefaultsWithResult: executionPoolToolDeps.setDefaultsWithResult } : {}),
        }
      : {
          setDefaults: defaultExecutionPoolDeps.setDefaults,
          setDefaultsWithResult: executionPoolToolDeps.setDefaultsWithResult ?? defaultExecutionPoolDeps.setDefaultsWithResult,
        }),
    isProjectBrain: executionPoolToolDeps.isProjectBrain ?? supervisionToolDeps.isProjectBrain,
    participantTurnRequired: executionPoolToolDeps.participantTurnRequired ?? toolDeps.participantTurnRequired,
    resolveTurnAccess: executionPoolToolDeps.resolveTurnAccess ?? toolDeps.executionPoolTurnAccess,
    probeSdks: executionPoolToolDeps.probeSdks ?? (async (runtimeCaller) => {
      if (runtimeCaller.sessionName) {
        const port = await resolveLiveHookPort().catch(() => null);
        if (port) {
          try {
            const response = await postHookSend(
              port,
              { from: runtimeCaller.sessionName },
              EXECUTION_POOL_SDKS_HOOK_PATH,
              runtimeCaller.sessionName,
              2_000,
              false,
            );
            if (response.ok === true && response.currentBrain && Array.isArray(response.sdks)) {
              return {
                currentBrain: response.currentBrain as ExecutionPoolSdkProbeResult['currentBrain'],
                sdks: response.sdks as ExecutionPoolSdkProbeResult['sdks'],
              };
            }
          } catch {
            // Fall back to local probe if hook is unavailable or daemon lacks the route.
          }
        }
      }
      return probeExecutionPoolSdks({ callerSessionName: runtimeCaller.sessionName ?? undefined });
    }),
    ...(executionPoolToolDeps.loadKnowledge ? { loadKnowledge: executionPoolToolDeps.loadKnowledge } : {}),
    ...(executionPoolToolDeps.saveKnowledge ? { saveKnowledge: executionPoolToolDeps.saveKnowledge } : {}),
  })) registered.set(name, tool);
  const hasCustomP2pHandlers = Boolean(
    p2pToolDeps.startRun
    || p2pToolDeps.getRun
    || p2pToolDeps.listRuns
    || p2pToolDeps.cancelRun
    || p2pToolDeps.invokeDaemonTool,
  );
  for (const [name, tool] of registerP2pMcpTools(server, caller, {
    ...(toolDeps.invokeDaemonP2pTool && !hasCustomP2pHandlers
      ? { invokeDaemonTool: toolDeps.invokeDaemonP2pTool }
      : {}),
    isProjectBrain: p2pToolDeps.isProjectBrain ?? supervisionToolDeps.isProjectBrain,
    participantTurnRequired: p2pToolDeps.participantTurnRequired ?? toolDeps.participantTurnRequired,
    ...p2pToolDeps,
  })) registered.set(name, tool);
  // Withheld tools are gone from public catalog and mcp_tool_search.
  // Retired supervision tools are deleted completely; retired memory tools
  // (`save_observation`, `save_preference`) stay off the public surface (0 schema
  // bytes) while remaining reachable via an internal hidden compat route for
  // legacy callers (preserving live participant/ownership checks and forwarding).
  const explicitlyWithheld = new Set([
    ...RETIRED_SUPERVISION_MCP_TOOL_NAMES,
    ...(catalogOptions.withheldTools ?? []),
  ]);
  for (const name of explicitlyWithheld) {
    registered.get(name)?.remove();
    registered.delete(name);
  }
  const hiddenCompatMemoryTools = new Map<string, RegisteredTool>();
  for (const name of RETIRED_MEMORY_MCP_TOOL_NAMES) {
    const tool = registered.get(name);
    if (!tool) continue;
    tool.remove();
    registered.delete(name);
    hiddenCompatMemoryTools.set(name, tool);
  }
  registerMcpToolDiscovery(server, registered, {
    catalogMode: catalogOptions.toolCatalogMode,
    remoteExtensions: catalogOptions.remoteMcpExtensions,
    actorUserId: caller.userId,
    resolveActorUserId: catalogOptions.resolveActorUserId,
    hiddenCompatTools: hiddenCompatMemoryTools,
  });
  return server;
}

function capabilityError(message: string): CapabilityErrorResult {
  return { status: 'error', reason: CAPABILITY_ERROR.FORBIDDEN, error: message, retryable: false };
}

export async function resolveDaemonCapabilityIdentity(
  caller: McpRuntimeCaller,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CapabilityRuntimeIdentity | null> {
  if (!caller.sessionName || !caller.providerId || !caller.serverId) return null;
  const port = await resolveLiveHookPort();
  if (!port) return null;
  try {
    const response = await postHookSend(port, {
      providerId: caller.providerId,
      serverId: caller.serverId,
    }, '/capability-identity', caller.sessionName, 2_000, false, env);
    const namespace = response.namespace;
    const validNamespace = Boolean(namespace && typeof namespace === 'object' && !Array.isArray(namespace)
      && isMemoryScope((namespace as ContextNamespace).scope)
      && validateMemoryScopeIdentity((namespace as ContextNamespace).scope, {
        user_id: (namespace as ContextNamespace).userId,
        project_id: (namespace as ContextNamespace).projectId,
        workspace_id: (namespace as ContextNamespace).workspaceId,
        org_id: (namespace as ContextNamespace).enterpriseId,
        tenant_id: (namespace as ContextNamespace).localTenant,
      }).ok);
    return response.ok === true
      && typeof response.ownerId === 'string'
      && response.providerId === caller.providerId
      && response.serverId === caller.serverId
      && response.sessionId === caller.sessionName
      && validNamespace
      && (response.projectDir === undefined
        || (typeof response.projectDir === 'string'
          && response.projectDir.length > 0
          && Buffer.byteLength(response.projectDir, 'utf8') <= 4096))
      ? {
          ownerId: response.ownerId,
          providerId: caller.providerId,
          serverId: caller.serverId,
          sessionId: caller.sessionName,
          namespace: namespace as ContextNamespace,
          ...(typeof response.projectDir === 'string' ? { projectDir: response.projectDir } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

const DELEGATION_REPLY_HOOK_TIMEOUT_MS = 10_000;

/**
 * Compose the production stdio-MCP send defaults onto the (possibly test-injected)
 * `toolDeps`, PER FIELD. Every send-dep field independently preserves an injected
 * value and falls back to the daemon-backed default when absent. This MUST NOT be
 * all-or-nothing: a caller that supplies ONLY a custom `dispatchMessage` still
 * gets the default `cancelSession` (so `send_stop` is not `internal_error`), the
 * capability resolver, and the run-authoritative limit resolver (so a model-driven
 * clone create still enforces per-run caps). Exported for unit-testing the
 * production seam without a full stdio harness.
 */
export function mergeDefaultToolDeps(
  caller: McpRuntimeCaller,
  toolDeps: MemoryMcpToolDeps,
  resourceOwner: SessionResourceOwner | null = sessionResourceOwnerFromEnv(),
  bridgeDeps: MemoryMcpDaemonBridgeDeps = {},
): MemoryMcpToolDeps {
  const resolveHookPort = bridgeDeps.resolveHookPort ?? resolveLiveHookPort;
  const resolveAuthority = bridgeDeps.resolveHookAuthority
    ?? (() => resolveHookAuthority(bridgeDeps.env ? { home: imcodesStateDir(bridgeDeps.env) } : {}));
  const resolveBridgeEnv = (): NodeJS.ProcessEnv => {
    const base = bridgeDeps.env ?? process.env;
    const cred = typeof bridgeDeps.hookCredential === 'function'
      ? bridgeDeps.hookCredential()
      : bridgeDeps.hookCredential;
    return cred ? { ...base, [HOOK_SESSION_CREDENTIAL_ENV]: cred } : base;
  };
  /** Resolve the hook endpoint or throw the ACCURATE endpoint-authority error.
   *
   *  This replaces `if (!port) throw new Error('daemon_memory_worker_unavailable')`.
   *  That line is why a stale `~/.imcodes/hook-port` (file 51915, live daemon
   *  51941) was reported as a memory/context worker outage: the memory worker
   *  was healthy the whole time and only the endpoint record had drifted. The
   *  taxonomy now says which of the two actually failed. */
  const requireHookPort = async (operation: string): Promise<number> => {
    const resolution = await resolveAuthority();
    if (resolution.ok) return resolution.port;
    throw new HookAuthorityUnavailableError(resolution.reason, operation, resolution.detail);
  };
  const enqueueTransportResend = bridgeDeps.enqueueTransportResend ?? enqueueDurableResend;
  const now = bridgeDeps.now ?? Date.now;
  const usesDefaultCapabilityService = !toolDeps.capabilityService && Boolean(caller.serverId);
  const resolveCapabilityIdentity = toolDeps.resolveCapabilityIdentity
    ?? (usesDefaultCapabilityService ? (c: McpRuntimeCaller) => resolveDaemonCapabilityIdentity(c, resolveBridgeEnv()) : undefined);
  const initialBridgeEnv = resolveBridgeEnv();
  const postSharedMachineAuthorityHook = resourceOwner && caller.sessionName
    ? createResourceOwnerHookWithEpochRefresh({
      resourceOwner,
      callerSessionName: caller.sessionName,
      requireHookPort,
      hookPath: SHARED_MACHINE_AUTHORITY_HOOK_PATH,
      timeoutMs: SHARED_MACHINE_AUTHORITY_REQUEST_TIMEOUT_MS,
      staleRuntimeError: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR,
      rejectStopped: true,
      env: initialBridgeEnv,
    })
    : null;
  const loadSharedMachineAuthority = createSessionSharedMachineAuthorityLoader({
    callerSessionName: caller.sessionName,
    resourceOwner,
    env: initialBridgeEnv,
    requireHookPort,
  });
  const refreshSharedMachineAuthority = resourceOwner && caller.sessionName
    ? createSessionSharedMachineAuthorityRefresher({
        callerSessionName: caller.sessionName,
        resourceOwner,
        env: initialBridgeEnv,
        requireHookPort,
      })
    : undefined;
  const loadCronAuthority = createSessionCronAuthorityLoader({
    callerSessionName: caller.sessionName,
    resourceOwner,
    env: initialBridgeEnv,
    requireHookPort,
  });
  return {
    ...toolDeps,
    cronOptions: {
      loadSharedMachineAuthority,
      ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
      loadCronAuthority,
      ...toolDeps.cronOptions,
    },
    verificationClientOptions: {
      loadSharedMachineAuthority,
      ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
      ...toolDeps.verificationClientOptions,
    },
    aliasClientOptions: {
      loadSharedMachineAuthority,
      ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
      ...toolDeps.aliasClientOptions,
    },
    voiceHotwordsClientOptions: {
      loadSharedMachineAuthority,
      ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
      ...toolDeps.voiceHotwordsClientOptions,
    },
    localPreviewBookmarksClientOptions: {
      loadSharedMachineAuthority,
      ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
      ...toolDeps.localPreviewBookmarksClientOptions,
    },
    miniAppsToolDeps: {
      ...(bridgeDeps.env ? { authorityHome: imcodesStateDir(bridgeDeps.env) } : {}),
      env: () => {
        const hasBridgeCred = bridgeDeps.hookCredential !== undefined;
        const base = bridgeDeps.env ?? (hasBridgeCred ? {} : process.env);
        const cred = typeof bridgeDeps.hookCredential === 'function'
          ? bridgeDeps.hookCredential()
          : bridgeDeps.hookCredential;
        if (cred) return { ...base, [HOOK_SESSION_CREDENTIAL_ENV]: cred };
        return hasBridgeCred ? envWithoutAmbientHookCredential(base) : base;
      },
      ...(bridgeDeps.resolveHookPort ? { resolveHookPort: bridgeDeps.resolveHookPort } : {}),
      ...toolDeps.miniAppsToolDeps,
    },
    memorySearchOptions: {
      loadSharedMachineAuthority,
      ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
      ...toolDeps.memorySearchOptions,
    },
    orchestratorDeps: {
      loadSharedMachineAuthority,
      ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
      ...toolDeps.orchestratorDeps,
    },
    pairTitleTurn: toolDeps.pairTitleTurn ?? (postSharedMachineAuthorityHook
      ? () => resolveTaskPairTitleTurn({ postAuthorityHook: postSharedMachineAuthorityHook, sessionName: caller.sessionName! })
      : undefined),
    recentTopicUserTriggeredTurn: toolDeps.recentTopicUserTriggeredTurn ?? (postSharedMachineAuthorityHook
      ? async () => {
          try {
            const answer = await postSharedMachineAuthorityHook();
            return typeof answer.userTriggeredTurn === 'boolean' ? answer.userTriggeredTurn : null;
          } catch {
            return null;
          }
        }
      : undefined),
    participantTurnRequired: toolDeps.participantTurnRequired
      ?? (postSharedMachineAuthorityHook ? participantTurnFromAuthorityHook(postSharedMachineAuthorityHook) : undefined),
    executionPoolTurnAccess: toolDeps.executionPoolTurnAccess
      ?? (toolDeps.participantTurnRequired
        ? async (): Promise<ExecutionPoolTurnAccess> => (
            (await toolDeps.participantTurnRequired!())
              ? { kind: 'forbidden' }
              : { kind: 'owner' }
          )
        : postSharedMachineAuthorityHook
          ? async (): Promise<ExecutionPoolTurnAccess> => {
              try {
                const state = turnAuthorityStateFromHookResponse(await postSharedMachineAuthorityHook());
                if (!state.isParticipantScoped) return { kind: 'owner' };
                if (
                  state.actorKind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.PARTICIPANT
                  && state.actorUserId
                  && state.actorUserId !== AMBIGUOUS_PARTICIPANT_ACTOR
                  && state.actorUserId !== IMCODES_EXTERNAL_CLI_SENDER
                  && typeof state.authority === 'string'
                  && state.authority.trim().length > 0
                ) {
                  return { kind: 'participant' };
                }
                return { kind: 'forbidden' };
              } catch {
                return { kind: 'forbidden' };
              }
            }
          : undefined),
    invokeDaemonExecutionPoolTool: toolDeps.invokeDaemonExecutionPoolTool
      ?? (resourceOwner && caller.sessionName
        ? (() => {
            const postExecutionPoolHook = createResourceOwnerHookWithEpochRefresh({
              resourceOwner,
              callerSessionName: caller.sessionName!,
              requireHookPort,
              hookPath: EXECUTION_POOL_DAEMON_RPC_PATH,
              timeoutMs: MEMORY_MCP_DEFAULT_REQUEST_TIMEOUT_MS,
              staleRuntimeError: DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR,
              rejectStopped: true,
              env: initialBridgeEnv,
            });
            return async (name: ExecutionPoolDaemonRpcToolName, input?: unknown) => {
              const response = await postExecutionPoolHook({ serverId: caller.serverId, tool: name, input });
              const result = response.result;
              if (!result || typeof result !== 'object' || Array.isArray(result)) {
                throw new Error('daemon_execution_pool_invalid_response');
              }
              return result as Record<string, unknown>;
            };
          })()
        : undefined),
    invokeDaemonP2pTool: toolDeps.invokeDaemonP2pTool
      ?? (resourceOwner && caller.sessionName
        ? (() => {
            const postP2pHook = createResourceOwnerHookWithEpochRefresh({
              resourceOwner,
              callerSessionName: caller.sessionName!,
              requireHookPort,
              hookPath: P2P_DAEMON_RPC_PATH,
              timeoutMs: MEMORY_MCP_DEFAULT_REQUEST_TIMEOUT_MS,
              staleRuntimeError: DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR,
              rejectStopped: true,
              env: initialBridgeEnv,
            });
            return async (name: P2pMcpToolName, input?: unknown) => {
              const response = await postP2pHook({ serverId: caller.serverId, tool: name, input });
              const result = response.result;
              if (!result || typeof result !== 'object' || Array.isArray(result)) {
                throw new Error('daemon_p2p_invalid_response');
              }
              return result as Record<string, unknown>;
            };
          })()
        : undefined),
    invokeDaemonMemoryTool: toolDeps.invokeDaemonMemoryTool
      ?? (resourceOwner && caller.sessionName
        ? (() => {
            // `runtimeEpoch` bumps on an ordinary session restart (tmux
            // pane respawn, restart-counter increment — see
            // `didRuntimeAuthorityChange` in session-store.ts) even while
            // THIS stdio MCP child keeps running unchanged as a child of
            // the same still-live CLI process. `resourceOwner` is captured
            // once from env vars at process spawn, so without a self-heal
            // every daemon-proxied call (including send_message) would 409
            // forever after any such restart. Cache the epoch and, on a
            // stale-runtime 409, refresh it from the on-disk record for
            // this EXACT `sessionInstanceId` only — never adopt whichever
            // session currently owns the name, which would let an orphaned
            // child from a deleted session impersonate an unrelated session
            // that later reused that name.
            const postResourceOwnerHook = createResourceOwnerHookWithEpochRefresh({
                resourceOwner,
                callerSessionName: caller.sessionName!,
                requireHookPort,
                hookPath: MEMORY_MCP_DAEMON_RPC_PATH,
                timeoutMs: MEMORY_MCP_DEFAULT_REQUEST_TIMEOUT_MS,
                staleRuntimeError: DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR,
                rejectStopped: true,
                env: initialBridgeEnv,
              });
            return async (name: MemoryMcpDaemonToolName, input?: unknown) => {
              const response = await postResourceOwnerHook({ serverId: caller.serverId, tool: name, input });
              const result = response.result;
              if (!result || typeof result !== 'object' || Array.isArray(result)) {
                throw new Error('daemon_memory_worker_invalid_response');
              }
              return result as Record<string, unknown>;
            };
          })()
        : undefined),
    // The stdio MCP process is intentionally a thin client of the
    // server-authoritative operation store. Keeping the executor in the main
    // daemon avoids splitting one install operation across two processes.
    capabilityService: toolDeps.capabilityService
      ?? (caller.serverId ? createServerCapabilityService({
        serverId: caller.serverId,
        loadSharedMachineAuthority,
        ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
        activateSkill: async (capability) => {
          const identity = await resolveCapabilityIdentity!(caller);
          return identity
            ? activateCapabilitySkill(capability, {
                ownerId: identity.ownerId,
                namespace: identity.namespace,
                sessionId: identity.sessionId,
                projectDir: identity.projectDir,
                providerId: identity.providerId,
                serverId: identity.serverId,
              })
            : capabilityError('Current authenticated Skill activation context is unavailable');
        },
      }) : undefined),
    ...(toolDeps.listAgentMcp
      ? { listAgentMcp: toolDeps.listAgentMcp }
      : usesDefaultCapabilityService
        ? { listAgentMcp: () => listAgentMcp() }
        : {}),
    ...(toolDeps.searchAgentMcpRegistry
      ? { searchAgentMcpRegistry: toolDeps.searchAgentMcpRegistry }
      : usesDefaultCapabilityService
        ? { searchAgentMcpRegistry: (query: string) => searchAgentMcpRegistry(query) }
        : {}),
    ...(resolveCapabilityIdentity ? { resolveCapabilityIdentity } : {}),
    peerAuditReply: toolDeps.peerAuditReply ?? (async (envelope) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon peer audit ingress is unavailable');
      if (!caller.sessionName) throw new Error('peer_audit_reply requires a scoped caller');
      return postHookSend(
        port,
        envelope as unknown as Record<string, unknown>,
        '/audit-reply',
        caller.sessionName,
        undefined,
        true,
        resolveBridgeEnv(),
      );
    }),
    delegationReply: toolDeps.delegationReply ?? (async (envelope) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon delegation reply ingress is unavailable');
      if (!caller.sessionName) throw new Error('delegation_reply requires a scoped caller');
      return postHookSend(
        port,
        envelope as unknown as Record<string, unknown>,
        '/delegation-reply',
        caller.sessionName,
        DELEGATION_REPLY_HOOK_TIMEOUT_MS,
        true,
        resolveBridgeEnv(),
      );
    }),
    restartSession: toolDeps.restartSession ?? (async (target, restartOptions) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon session restart control is unavailable');
      if (!caller.sessionName) throw new Error('session_restart requires a scoped caller');
      const response = await postHookSend(port, {
        from: caller.sessionName,
        to: target.name,
        reset: restartOptions.reset,
      }, MEMORY_MCP_SESSION_RESTART_HOOK_PATH, caller.sessionName, undefined, false, resolveBridgeEnv());
      return response.accepted === true;
    }),
    restartSessionBatch: toolDeps.restartSessionBatch ?? (async (targets) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon session restart control is unavailable');
      if (!caller.sessionName) throw new Error('session_restart requires a scoped caller');
      const response = await postHookSend(port, {
        from: caller.sessionName,
        targets: targets.map((item) => ({ target: item.target.name, reset: item.reset, ...(item.idempotencyKey ? { idempotencyKey: item.idempotencyKey } : {}) })),
      }, MEMORY_MCP_SESSION_RESTART_BATCH_HOOK_PATH, caller.sessionName, undefined, false, resolveBridgeEnv());
      return response;
    }),
    closeSession: toolDeps.closeSession ?? (async (request) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon session close control is unavailable');
      if (!caller.sessionName) throw new Error('session_close requires a scoped caller');
      try {
        const response = await postHookSend(port, {
          from: caller.sessionName,
          target: request.target,
          ...(request.force ? { force: true } : {}),
          ...(request.confirmUserCreated ? { confirmUserCreated: true } : {}),
        }, MEMORY_MCP_SESSION_CLOSE_HOOK_PATH, caller.sessionName, undefined, false, resolveBridgeEnv());
        const { ok: _ok, ...result } = response;
        return result as unknown as SessionCloseResult;
      } catch (hookError) {
        // A daemon older than this tool answers an unknown path with an empty 404.
        if (hookError instanceof Error && /status 404\b/u.test(hookError.message)) {
          throw new Error('this daemon does not support session_close; upgrade the daemon');
        }
        throw hookError;
      }
    }),
    renameSession: toolDeps.renameSession ?? (async (request) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon session rename control is unavailable');
      if (!caller.sessionName) throw new Error('session_rename requires a scoped caller');
      try {
        const response = await postHookSend(port, {
          from: caller.sessionName,
          ...(request.target ? { target: request.target } : {}),
          label: request.label,
        }, MEMORY_MCP_SESSION_RENAME_HOOK_PATH, caller.sessionName, undefined, false, resolveBridgeEnv());
        return response as unknown as SessionRenameResult;
      } catch (hookError) {
        if (hookError instanceof Error && ((hookError as { statusCode?: number }).statusCode === 404 || /status 404\b/u.test(hookError.message))) {
          throw new Error('this daemon does not support session_rename; upgrade the daemon');
        }
        throw hookError;
      }
    }),
    setSubSessionPin: toolDeps.setSubSessionPin ?? (async (request) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon session pin control is unavailable');
      if (!caller.sessionName) throw new Error('session_pin requires a scoped caller');
      try {
        const response = await postHookSend(port, {
          from: caller.sessionName,
          ...(request.target ? { target: request.target } : {}),
          pinned: request.pinned,
        }, MEMORY_MCP_SESSION_PIN_HOOK_PATH, caller.sessionName, undefined, false, resolveBridgeEnv());
        return response as unknown as import('../../shared/subsession-pin.js').SubSessionPinResponse;
      } catch (hookError) {
        if (hookError instanceof Error && ((hookError as { statusCode?: number }).statusCode === 404 || /status 404\b/u.test(hookError.message))) {
          throw new Error('this daemon does not support session_pin; upgrade the daemon');
        }
        throw hookError;
      }
    }),
    manageAdvisoryCouncil: toolDeps.manageAdvisoryCouncil ?? (async (request) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon advisory council control is unavailable');
      if (!caller.sessionName) throw new Error('advisory_council_manage requires a scoped caller');
      try {
        const response = await postHookSend(port, {
          from: caller.sessionName,
          ...request,
        }, ADVISORY_COUNCIL_HOOK_PATH, caller.sessionName, undefined, true, resolveBridgeEnv());
        return response as unknown as import('./advisory-council-provision.js').AdvisoryCouncilManageResult;
      } catch (hookError) {
        if (hookError instanceof Error && ((hookError as { statusCode?: number }).statusCode === 404 || /status 404\b/u.test(hookError.message))) {
          throw new Error('this daemon does not support advisory_council_manage; upgrade the daemon');
        }
        throw hookError;
      }
    }),
    orgUnitsToolDeps: {
      ...(((toolDeps as { orgUnitsToolDeps?: OrgUnitsMcpToolDeps }).orgUnitsToolDeps) ?? {}),
      orgUnitsClientOptions: {
        ...(((toolDeps as { orgUnitsToolDeps?: OrgUnitsMcpToolDeps }).orgUnitsToolDeps?.orgUnitsClientOptions) ?? {}),
        callerSessionName:
          ((toolDeps as { orgUnitsToolDeps?: OrgUnitsMcpToolDeps }).orgUnitsToolDeps?.orgUnitsClientOptions?.callerSessionName)
          ?? caller.sessionName
          ?? undefined,
        deliverLocalMessage:
          ((toolDeps as { orgUnitsToolDeps?: OrgUnitsMcpToolDeps }).orgUnitsToolDeps?.orgUnitsClientOptions?.deliverLocalMessage)
          ?? (async (req) => {
            const port = await resolveHookPort();
            if (!port) return { ok: false, error: 'daemon hook server is unavailable' };
            if (!caller.sessionName) return { ok: false, error: 'dispatch_task requires a scoped caller' };
            try {
              const response = await postHookSend(port, {
                from: caller.sessionName,
                to: req.target,
                message: req.message,
                depth: 0,
                idempotencyKey: req.idempotencyKey,
              }, '/send', caller.sessionName, undefined, false, resolveBridgeEnv());
              return { ok: true, status: response.queued === true ? 'queued' : 'delivered' };
            } catch (err) {
              return { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
          }),
        deliverCollabMessage:
          ((toolDeps as { orgUnitsToolDeps?: OrgUnitsMcpToolDeps }).orgUnitsToolDeps?.orgUnitsClientOptions?.deliverCollabMessage)
          ?? (async (req) => {
            try {
              const { collabSendMessage } = await import('./collab-client.js');
              const res = await collabSendMessage({
                targetServer: req.targetServer,
                ...(req.targetServerId ? { targetServerId: req.targetServerId } : {}),
                targetSession: req.targetSession,
                message: req.message,
                fromSession: caller.sessionName ?? undefined,
                fromProject: caller.projectName ?? undefined,
                fromProjectRoot: caller.projectRoot ?? undefined,
                idempotencyKey: req.idempotencyKey,
              }, {
                loadSharedMachineAuthority,
                ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
              });
              return { ok: true, status: res.status };
            } catch (err) {
              return { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
          }),
      },
      provisionDepartment: (toolDeps as { orgUnitsToolDeps?: OrgUnitsMcpToolDeps }).orgUnitsToolDeps?.provisionDepartment ?? (async (request) => {
        const port = await resolveHookPort();
        if (!port) throw new Error('daemon org-unit provisioning control is unavailable');
        if (!caller.sessionName) throw new Error('provision_department requires a scoped caller');
        try {
          const response = await postHookSend(port, {
            from: caller.sessionName,
            ...request,
          }, ORG_UNIT_PROVISION_HOOK_PATH, caller.sessionName, undefined, true, resolveBridgeEnv());
          return response as unknown as Record<string, unknown>;
        } catch (hookError) {
          if (hookError instanceof Error && ((hookError as { statusCode?: number }).statusCode === 404 || /status 404\b/u.test(hookError.message))) {
            throw new Error('this daemon does not support provision_department; upgrade the daemon');
          }
          throw hookError;
        }
      }),
    },
    createSession: toolDeps.createSession ?? (async (request) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon session create control is unavailable');
      if (!caller.sessionName) throw new Error('session_create requires a scoped caller');
      try {
        const response = await postHookSend(port, {
          from: caller.sessionName,
          ...(request.kind ? { kind: request.kind } : {}),
          ...(request.project !== undefined ? { project: request.project } : {}),
          ...(request.dir !== undefined ? { dir: request.dir } : {}),
          ...(request.agentType ? { agentType: request.agentType } : {}),
          ...('label' in request && request.label !== undefined ? { label: request.label } : {}),
          ...(request.model ? { model: request.model } : {}),
          ...(request.effort ? { effort: request.effort } : {}),
          ...(request.pin !== undefined ? { pin: request.pin } : {}),
          ...(request.identity !== undefined ? { identity: request.identity } : {}),
          ...(request.targetServer ? { targetServer: request.targetServer } : {}),
          ...(request.targetServerId ? { targetServerId: request.targetServerId } : {}),
        }, MEMORY_MCP_SESSION_CREATE_HOOK_PATH, caller.sessionName, undefined, false, resolveBridgeEnv());
        return response as unknown as SessionCreateResult;
      } catch (hookError) {
        if (hookError instanceof Error && ((hookError as { statusCode?: number }).statusCode === 404 || /status 404\b/u.test(hookError.message))) {
          throw new Error('this daemon does not support session_create; upgrade the daemon');
        }
        throw hookError;
      }
    }),
    listSessionModels: toolDeps.listSessionModels ?? (async (target) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon model control is unavailable');
      if (!caller.sessionName) throw new Error('session_model requires a scoped caller');
      return postHookSend(port, { from: caller.sessionName, to: target }, MEMORY_MCP_SESSION_MODEL_LIST_HOOK_PATH, caller.sessionName, undefined, false, resolveBridgeEnv());
    }),
    legacyToolForwarder: toolDeps.legacyToolForwarder ?? (caller.sessionName ? async (tool, input) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon task-pair hook is unavailable');
      const response = await postHookSend(port, { from: caller.sessionName, tool, input }, TASK_PAIR_LEGACY_TOOL_HOOK_PATH, caller.sessionName!, undefined, false, resolveBridgeEnv());
      return {
        handled: response.handled === true,
        ...(response.result && typeof response.result === 'object' ? { result: response.result as Record<string, unknown> } : {}),
      };
    } : undefined),
    setSessionModel: toolDeps.setSessionModel ?? (async (target, model, thinking) => {
      const port = await resolveHookPort();
      if (!port) throw new Error('daemon model control is unavailable');
      if (!caller.sessionName) throw new Error('session_model requires a scoped caller');
      return postHookSend(port, { from: caller.sessionName, to: target, ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) }, MEMORY_MCP_SESSION_MODEL_SET_HOOK_PATH, caller.sessionName, undefined, false, resolveBridgeEnv());
    }),
    // FULL-node machine tools relay through the daemon's own bound credential.
    // An injected override (tests) wins; otherwise the daemon default is used.
    // This stdio MCP server only runs on FULL nodes, so the tools are advertised
    // (a controlled node never starts it — see registerMemoryMcpTools gate).
    machineDeps: toolDeps.machineDeps ?? createDaemonMachineToolDeps({
      resourceOwner,
      loadSharedMachineAuthority: resourceOwner && caller.sessionName
        ? async () => {
            return sharedMachineAuthorityFromHookResponse(await postSharedMachineAuthorityHook!());
          }
        : async () => null,
      ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
      participantTurnRequired: toolDeps.participantTurnRequired
        ?? (postSharedMachineAuthorityHook ? participantTurnFromAuthorityHook(postSharedMachineAuthorityHook) : undefined),
      isOwnerTurnAuthority: postSharedMachineAuthorityHook
        ? async () => {
            const answer = await postSharedMachineAuthorityHook();
            return answer.ok === true
              && answer.required === false
              && (answer.authority == null || answer.actorKind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER);
          }
        : undefined,
    }),
    cloudDocsDeps: toolDeps.cloudDocsDeps ?? createDaemonCloudDocsToolDeps({
      ...(bridgeDeps.env || bridgeDeps.hookCredential ? { env: initialBridgeEnv } : {}),
      ...(caller.sessionName ? { sessionName: caller.sessionName } : {}),
      loadSharedMachineAuthority,
      ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
      resolveDefaultMountScope: async () => {
        const participantTurnFn = toolDeps.participantTurnRequired
          ?? (postSharedMachineAuthorityHook ? participantTurnFromAuthorityHook(postSharedMachineAuthorityHook) : undefined);
        const ctx = await resolveCallerKnowledgeScopeContext(caller, participantTurnFn);
        return {
          orgUnitIds: ctx.orgUnitAncestorIds,
          projectKey: ctx.defaultProjectKey,
          sharedSession: ctx.sharedSession,
        };
      },
    }),
    collabDeps: toolDeps.collabDeps ?? {
      clientDeps: {
        loadSharedMachineAuthority,
        ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
      },
      ...(postSharedMachineAuthorityHook
        ? {
            isOwnerTurnAuthority: async () => {
              try {
                const answer = await postSharedMachineAuthorityHook();
                return answer.ok === true
                  && answer.required === false
                  && (answer.authority == null || answer.actorKind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER);
              } catch {
                return false;
              }
            },
          }
        : {}),
    },
    sendDeps: {
      ...toolDeps.sendDeps,
      // The stdio MCP runs in a child process, so its local transport/tmux
      // maps cannot prove whether a session omitted by a sessions.json refresh
      // is still alive. Query the main daemon's authoritative directory once
      // instead of turning a transient omission into `target not found`.
      isSessionAuthoritativelyActive:
        toolDeps.sendDeps?.isSessionAuthoritativelyActive
        ?? (async (candidate: SessionRecord) => {
          const port = await resolveHookPort();
          if (!port) return false;
          try {
            const response = await postHookSend(port, {}, '/sessions/live', caller.sessionName ?? undefined, 2_000, false, resolveBridgeEnv());
            const sessions = Array.isArray(response.sessions) ? response.sessions : [];
            const current = sessions.find((entry) => (
              entry && typeof entry === 'object'
              && (entry as { name?: unknown }).name === candidate.name
            )) as { state?: unknown } | undefined;
            return Boolean(current && current.state !== 'stopped' && current.state !== 'error');
          } catch {
            return false;
          }
        }),
      // Production stdio MCP consults the daemon's static capability
      // advertisement for the execution-clone send/destroy gate instead of
      // defaulting to enabled. An explicitly-injected override (tests) wins —
      // the `??` is on the FUNCTION, so an injected fn returning `false` still
      // wins (we never fall back on a false RESULT, only an absent fn).
      isExecutionCloneCapabilityEnabled:
        toolDeps.sendDeps?.isExecutionCloneCapabilityEnabled
        ?? (() => isDaemonCapabilityAdvertised(EXECUTION_CLONE_CAPABILITY_V1)),
      // N2 (the standalone-MCP watershed): inject the run-authoritative limit
      // resolver so a model-driven `send_message.clone` on this stdio path
      // enforces the SAME tighter per-run limits the programmatic Team path
      // does — instead of always defaulting to cap=3/60min. Compose with any
      // explicitly-injected resolver (tests) rather than clobbering it; the
      // per-call `??` preserves the fallback even when an injected resolver
      // returns `undefined` for a given run. Keyed by the validated `parentRunId`.
      resolveExecutionCloneLimits: (parentRunId: string) =>
        toolDeps.sendDeps?.resolveExecutionCloneLimits?.(parentRunId)
        ?? resolveExecutionCloneLimitsForParentRun(parentRunId),
      // Per-field default: an injected `dispatchMessage` (tests) wins; otherwise
      // POST the daemon hook /send default.
      dispatchMessage:
        toolDeps.sendDeps?.dispatchMessage
        ?? (async (target: SessionRecord, message: string, options) => {
          if (!caller.sessionName) throw new Error('send_message requires a scoped caller');
          const port = await resolveHookPort();
          if (!port) {
            const recipient = recipientFromSessionRecord(target);
            const transportTarget = (
              target.runtimeType ?? getSessionRuntimeType(target.agentType)
            ) === 'transport';
            // Only the append-only supervised continuation path has enough
            // durable identity to survive a transient hook outage. Process
            // sends and other control operations remain fail-closed because a
            // child MCP process cannot safely emulate daemon ownership.
            if (
              !transportTarget
              || options.deliveryMode !== MEMORY_MCP_SEND_DELIVERY_MODES.APPEND
              || !options.supervision
              || !recipient
            ) {
              throw new Error('daemon hook server is unavailable');
            }
            const durableStore = getTransportQueueStore();
            if (
              durableStore.queueBelongsTo(target.name, recipient)
              && durableStore.hasDeliveryTombstone(target.name, options.messageId)
            ) {
              // This is not optimistic acknowledgement: daemon-owned drain
              // already committed exact delivery in the current queue epoch.
              return 'sent';
            }
            const queued = enqueueTransportResend(target.name, {
              recipient,
              text: message,
              commandId: options.messageId,
              clientMessageId: options.messageId,
              ...(options.sharedActor ? { sharedActor: options.sharedActor } : {}),
              deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
              queuedAt: now(),
            });
            if (!queued.accepted) {
              throw new Error(`daemon hook server is unavailable; durable queue rejected: ${queued.reason}`);
            }
            return 'queued';
          }
          const body = {
            from: caller.sessionName,
            to: target.name,
            message,
            depth: 0,
            ...(options.emergency ? { emergency: true } : {}),
            ...(options.force ? { force: true } : {}),
            ...(options.deliveryMode ? { deliveryMode: options.deliveryMode } : {}),
            ...(options.supervision ? {
              supervision: options.supervision,
              messageId: options.messageId,
            } : {}),
          };
          if (options.command) {
            // Dedicated path: an older daemon answers 404 and the command is
            // refused, never delivered wrapped through the ordinary `/send`.
            try {
              const response = await postHookSend(port, body, SEND_COMMAND_HOOK_PATH, caller.sessionName ?? undefined, undefined, false, resolveBridgeEnv());
              return response.queued === true ? 'queued' : 'sent';
            } catch (err) {
              if (err instanceof Error && /status 404\b/.test(err.message)) {
                throw new Error(SEND_COMMAND_ERRORS.UNSUPPORTED_DAEMON);
              }
              throw err;
            }
          }
          const response = await postHookSend(port, body, '/send', caller.sessionName ?? undefined, undefined, false, resolveBridgeEnv());
          return response.queued === true ? 'queued' : 'sent';
        }),
      // Per-field default: an injected `cancelSession` (tests) wins; otherwise
      // POST the daemon hook /stop default. Required so `send_stop` from this
      // stdio path force-stops a target instead of returning `internal_error`.
      cancelSession:
        toolDeps.sendDeps?.cancelSession
        ?? (async (target: SessionRecord) => {
          const port = await resolveHookPort();
          if (!port) throw new Error('daemon hook server is unavailable');
          if (!caller.sessionName) throw new Error('send_stop requires a scoped caller');
          const res = await postHookSend(port, {
            from: caller.sessionName,
            to: target.name,
          }, '/stop', caller.sessionName, undefined, false, resolveBridgeEnv());
          return (res as { stopped?: boolean }).stopped !== false;
        }),
    },
  };
}

export function createMemoryMcpServerFromEnv(options: MemoryMcpServerOptions = {}): McpServer {
  const env = options.env ?? process.env;
  const caller = parseMcpRuntimeCallerFromEnv(env, 'stdio');
  const admissionOwner = sessionResourceOwnerFromEnv(env as NodeJS.ProcessEnv);
  const mergedDeps = mergeDefaultToolDeps(caller, options.toolDeps ?? {}, admissionOwner, { env: env as NodeJS.ProcessEnv });
  const explicitLoadSharedAuthority = options.toolDeps?.cronOptions?.loadSharedMachineAuthority;
  const loadTurnAuthorityState = !explicitLoadSharedAuthority
    ? createSessionTurnAuthorityStateLoader({
        callerSessionName: caller.sessionName,
        resourceOwner: admissionOwner,
        env: env as NodeJS.ProcessEnv,
      })
    : undefined;
  const remoteMcpExtensions = options.remoteMcpExtensions
    ?? (caller.serverId
      ? createRemoteMcpExtensionsClient({
          env,
          actorUserId: caller.userId,
          ...(loadTurnAuthorityState
            ? { loadTurnAuthorityState }
            : { loadSharedMachineAuthority: explicitLoadSharedAuthority }),
          ...(mergedDeps.cronOptions?.refreshSharedMachineAuthority
            ? { refreshSharedMachineAuthority: mergedDeps.cronOptions.refreshSharedMachineAuthority }
            : {}),
          resolveCallerPartitionKey: () => [
            caller.transport,
            caller.serverId ?? '',
            caller.sessionName ?? '',
            admissionOwner?.sessionInstanceId ?? '',
            caller.userId ?? '',
          ].join('|'),
        })
      : undefined);
  return createMemoryMcpServer(
    caller,
    mergedDeps,
    options.messagePinToolDeps,
    // Fourth argument was MISSING, so supervisionToolDeps defaulted to {} and
    // every supervision tool reported `supervision registry not bound`.
    options.supervisionToolDeps ?? createSupervisionMcpToolDeps(),
    {
      toolCatalogMode: parseMcpToolCatalogMode(env[MEMORY_MCP_ENV_KEYS.TOOL_CATALOG_MODE]),
      resourceGuard: options.resourceGuard,
      daemonAdmissionEnabled: Boolean(
        admissionOwner && admissionOwner.sessionName === caller.sessionName,
      ),
      daemonAdmissionOwner: admissionOwner,
      ...(options.withheldTools ? { withheldTools: options.withheldTools } : {}),
      ...(remoteMcpExtensions ? { remoteMcpExtensions } : {}),
    },
    options.executionPoolToolDeps,
    options.p2pToolDeps,
  );
}


/**
 * On a `pairs` project the legacy supervision tools (supervision_*,
 * peer_audit_reply) are not published at all: pairs work through
 * IMCODES_TASK markers. Asked of the daemon once, at MCP startup; if the daemon
 * cannot answer, nothing is withheld (the daemon still answers those tools
 * with the pairs view when it is back).
 */
export async function resolveTaskPairWithheldMcpTools(
  caller: McpRuntimeCaller,
  deps: { resolveHookPort?: typeof resolveLiveHookPort; postHook?: typeof postHookSend } = {},
): Promise<readonly string[]> {
  // The legacy child/daemon handshake is retired. Keep this exported seam for
  // callers that still pass withheldTools, but never probe the daemon or return
  // the old names on any project.
  void caller;
  void deps;
  return [];
}

export async function runMemoryMcpServer(options: MemoryMcpServerOptions = {}): Promise<void> {
  let cleanup: (() => Promise<void>) | null = null;
  const env = options.env ?? process.env;
  // The orphan guard, armed BEFORE any awaited startup work.
  //
  // A clean EOF already drains this process today, but the leaked children were
  // the shape where EOF never arrives because another process still holds the
  // write end of stdin; only parent liveness catches that. Arming it after
  // `loadStore()`/`registerMcpProcessResource()` left a real hole: an owner that
  // died during that window reparented this process first, so the snapshot and
  // every later poll both read the reparent target and the guard could never
  // fire. The snapshot itself is taken at module evaluation, earlier still --
  // see MCP_PROCESS_START_PARENT_PID.
  //
  // Teardown is indirected because it does not exist yet: whatever cleanup is
  // registered by the time the guard fires is what runs, and before that a
  // parent-loss exit has nothing to release beyond the process itself.
  let activeShutdown: () => Promise<void> = async () => {};
  const declaredParentPid = Number(env[IMCODES_MCP_PARENT_PID_ENV]);
  installMcpStdioLifecycle({
    stdin: process.stdin,
    stdout: process.stdout,
    shutdown: () => activeShutdown(),
    exit: (code) => process.exit(code),
    getParentPid: () => process.ppid,
    initialParentPid: MCP_PROCESS_START_PARENT_PID,
    ...(Number.isSafeInteger(declaredParentPid) && declaredParentPid > 0
      ? { expectedParentPid: declaredParentPid }
      : {}),
    // Armed is reported on stderr, never stdout: stdout is the JSON-RPC channel.
    // This is the line that proves the guard is live before the server answers
    // anything, which is precisely the window the leak lived in.
    onArmed: (parentPid) => {
      process.stderr.write(`[memory-mcp] parent liveness guard armed (parent=${parentPid})\n`);
    },
    // Tests need detection within seconds; production does not care whether a
    // leaked process is reaped in 1s or 30s, so the default stays cheap.
    ...(Number.isFinite(Number(env.IMCODES_MCP_PARENT_POLL_MS))
      && Number(env.IMCODES_MCP_PARENT_POLL_MS) > 0
      ? { parentPollMs: Number(env.IMCODES_MCP_PARENT_POLL_MS) }
      : {}),
  });
  try {
    await loadStore();
    let rssPressureReported = false;
    const guard = createDefaultMemoryMcpResourceGuard(env, ({ cpuRatio, strikes }) => {
      process.stderr.write(`[memory-mcp] sustained single-core CPU: ratio=${cpuRatio.toFixed(2)} strikes=${strikes}; rejecting calls until a healthy CPU window (stdio preserved)\n`);
    }, () => {
      process.stderr.write('[memory-mcp] CPU pressure recovered; accepting calls\n');
    });
    const withheldTools = options.withheldTools
      ?? await resolveTaskPairWithheldMcpTools(parseMcpRuntimeCallerFromEnv(env, 'stdio'));
    const server = createMemoryMcpServerFromEnv({ ...options, resourceGuard: guard, withheldTools });
    const owner = sessionResourceOwnerFromEnv(env as NodeJS.ProcessEnv);
    // Supervised backends are safe for the CPU watchdog to terminate: the
    // lightweight parent preserves stdio and starts a clean generation. Keep
    // legacy direct generations distinguishable so rollout never kills a
    // transport that has no reconnect owner.
    const resourcePrefix = env[IMCODES_MEMORY_MCP_BACKEND_ENV] === '1' ? MCP_RESOURCE_PREFIX.BACKEND : MCP_RESOURCE_PREFIX.DIRECT;
    // A provider-hosted generation (see SESSION_RESOURCE_LIFETIME) shares its
    // bootstrap's lifetime: owner-based reaping must skip the backend too.
    const resourceId = owner
      ? await registerMcpProcessResource(owner, process.pid, false, resourcePrefix, sessionResourceLifetimeFromEnv(env))
      : null;
    let previousCpu = process.cpuUsage();
    let previousWall = Date.now();
    const cpuTimer = setInterval(() => {
      const now = Date.now();
      const usage = process.cpuUsage(previousCpu);
      guard.observeCpuWindow(usage.user + usage.system, now - previousWall);
      const memoryLimitExceeded = guard.memoryLimitExceeded();
      if (memoryLimitExceeded && !rssPressureReported) {
        rssPressureReported = true;
        process.stderr.write('[memory-mcp] process RSS budget exceeded; rejecting calls until RSS recovers (stdio preserved)\n');
      } else if (!memoryLimitExceeded && rssPressureReported) {
        rssPressureReported = false;
        process.stderr.write('[memory-mcp] RSS pressure recovered; accepting calls\n');
      }
      previousCpu = process.cpuUsage();
      previousWall = now;
    }, MEMORY_MCP_WATCHDOG.SAMPLE_INTERVAL_MS);
    cpuTimer.unref?.();
    // Idempotent: a signal, an EOF and a parent-loss tick can all land in the
    // same turn of the loop. Whoever arrives first owns the teardown; everyone
    // else awaits that same promise instead of racing a second release/close.
    let releaseOwnResource = true;
    const { release: activeCleanup, shutdown } = createIdempotentShutdown({
      release: async () => {
        clearInterval(cpuTimer);
        if (releaseOwnResource && owner && resourceId) await releaseSessionResource(resourceId, owner).catch(() => {});
      },
      close: () => server.close(),
    });
    cleanup = activeCleanup;
    process.once('beforeExit', () => { void activeCleanup(); });
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        // The reaper holds the registry lock while signalling this PID. Like
        // the bootstrap, leave row removal to it instead of waiting for its
        // SIGKILL deadline. After an external signal the dead-PID sweep can
        // safely retire the row.
        releaseOwnResource = false;
        void shutdown().finally(() => process.exit(0));
      });
    }
    activeShutdown = shutdown;
    await server.connect(new StdioServerTransport());
  } catch (err) {
    await cleanup?.();
    if (err instanceof MemoryMcpCallerEnvError) {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 2;
      return;
    }
    throw err;
  }
}
