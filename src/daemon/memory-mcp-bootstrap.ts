import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import catalog from './memory-mcp-bootstrap-catalog.json' with { type: 'json' };
import {
  RETIRED_SUPERVISION_MCP_MESSAGE,
  RETIRED_SUPERVISION_MCP_TOOL_SET,
} from '../../shared/memory-mcp-contracts.js';
import { MEMORY_MCP_SERVER_INSTRUCTIONS } from '../../shared/mcp-tool-distribution.js';
import { MCP_TOOL_GROUPS } from '../../shared/mcp-tool-discovery.js';
import {
  MCP_RESOURCE_PREFIX,
  SESSION_RESOURCE_HANDLE_TYPE,
  SESSION_RESOURCE_KIND,
  SESSION_RESOURCE_OWNER_ENV,
  SESSION_RESOURCE_RELEASE_REASON,
  sessionResourceLifetimeFromEnv,
} from '../../shared/session-resource-lifecycle.js';
import { SessionResourceRegistry, type SessionResourceOwner } from './session-resource-registry.js';
import {
  IMCODES_MCP_PARENT_PID_ENV,
  IMCODES_MEMORY_MCP_BACKEND_ENV,
  MCP_PROCESS_START_PARENT_PID,
  installMcpStdioLifecycle,
} from './mcp-stdio-lifecycle.js';
import {
  MCP_BOOTSTRAP_EXIT_REASON,
  MCP_LIFECYCLE_EVENT,
  appendMcpLifecycleEvent,
  type McpBootstrapExitReason,
} from './mcp-lifecycle-log.js';

type JsonRpcId = string | number | null;
type JsonRpcMessage = Record<string, unknown> & { id?: JsonRpcId; method?: string };
type Tool = Record<string, unknown> & { name?: string };

interface BootstrapCatalog {
  version: number;
  dynamic: Tool[];
  static_full: Tool[];
}

const catalogs = catalog as BootstrapCatalog;
const BACKEND_START_TIMEOUT_MS = 60_000;
const QUEUED_REQUEST_TIMEOUT_MS = 30_000;
const IN_FLIGHT_REQUEST_TIMEOUT_MS = 30_000;
// Keep the transport-side watchdog at least as large as the resource guard's
// maximum transfer budget. A 2 GiB relay can legitimately outlive the old
// 15-minute bootstrap timer even while every individual attempt is bounded.
const TOOL_CALL_DEFAULT_TIMEOUT_MS = 60 * 60_000;
const TOOL_CALL_TIMEOUT_HEADROOM_MS = 60_000;
const TOOL_CALL_MAX_DECLARED_TIMEOUT_MS = 60 * 60_000;
const BACKEND_STABLE_UPTIME_MS = 30_000;
const BACKEND_IDLE_TIMEOUT_MS = 5 * 60_000;
const BACKEND_CALLER_ENV_EXIT_CODE = 2;
const BACKEND_FATAL_ERROR_CODE = -32004;
const MAX_QUEUED_REQUESTS = 64;
const RESTART_DELAYS_MS = [250, 1_000, 3_000, 5_000] as const;

interface DiscoveryCallMeta {
  query: string;
  hadFallback: boolean;
  activatesSelection: boolean;
  seq?: number;
}

interface QueuedMessage {
  message: JsonRpcMessage;
  timer: ReturnType<typeof setTimeout> | null;
  discovery?: DiscoveryCallMeta;
}

interface InFlightRequest {
  id: JsonRpcId;
  generation: number;
  timer: ReturnType<typeof setTimeout>;
  discovery?: DiscoveryCallMeta;
}

function testOnlyDuration(name: string, fallback: number): number {
  if (process.env.NODE_ENV !== 'test') return fallback;
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function writeMessage(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function requestId(message: JsonRpcMessage): JsonRpcId | undefined {
  return Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : undefined;
}

function requestedToolTimeoutMs(message: JsonRpcMessage): number | null {
  if (message.method !== 'tools/call') return null;
  const params = message.params;
  if (!params || typeof params !== 'object') return null;
  const args = (params as { arguments?: unknown }).arguments;
  if (!args || typeof args !== 'object') return null;
  const timeoutMs = (args as { timeoutMs?: unknown }).timeoutMs;
  return Number.isSafeInteger(timeoutMs) && (timeoutMs as number) > 0
    ? Math.min(timeoutMs as number, TOOL_CALL_MAX_DECLARED_TIMEOUT_MS)
    : null;
}

function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcMessage {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function serverInfo(protocolVersion: unknown): JsonRpcMessage {
  return {
    jsonrpc: '2.0',
    result: {
      protocolVersion: typeof protocolVersion === 'string' ? protocolVersion : '2024-11-05',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'imcodes-memory', version: '0.1.0' },
      instructions: MEMORY_MCP_SERVER_INSTRUCTIONS,
    },
  };
}

function backendCommand(): { command: string; args: string[] } {
  // Tests may substitute a tiny deterministic backend. Never honor the seam
  // outside NODE_ENV=test, so production cannot be redirected through env.
  const fixture = process.env.NODE_ENV === 'test'
    ? process.env.IMCODES_MEMORY_MCP_TEST_BACKEND_ENTRY
    : undefined;
  if (fixture) return { command: process.execPath, args: [fixture] };
  const entry = process.argv[1];
  if (!entry) throw new Error('memory_mcp_entry_unavailable');
  return {
    command: process.execPath,
    args: [...process.execArgv, entry, 'memory', 'mcp'],
  };
}

/**
 * A tiny, durable stdio endpoint in front of the heavyweight memory server.
 * It answers initialize/tools-list from immutable local data and owns backend
 * restart, so a cold import, crash, or watchdog termination cannot disconnect
 * the SDK's MCP transport generation.
 */
export async function runMemoryMcpBootstrap(): Promise<void> {
  const configuredMode = process.env.IMCODES_MCP_TOOL_CATALOG_MODE === 'static_full'
    ? 'static_full'
    : 'dynamic';
  const usingTestBackend = Boolean(
    process.env.NODE_ENV === 'test' && process.env.IMCODES_MEMORY_MCP_TEST_BACKEND_ENTRY,
  );
  const staticBuiltinToolNames = new Set(
    [...catalogs.dynamic, ...catalogs.static_full]
      .map((tool) => tool.name)
      .filter((name): name is string => typeof name === 'string' && name.length > 0),
  );
  const staticBuiltinGroupIds = new Set(MCP_TOOL_GROUPS.map((group) => group.id));
  let cachedTools: Tool[] = catalogs[configuredMode];
  let cachedRemoteToolNames = new Set<string>();
  let backend: ChildProcessWithoutNullStreams | null = null;
  let backendReady = false;
  let generation = 0;
  let restartAttempt = 0;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let stableBackendTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let backendFatalError: string | null = null;
  let shuttingDown = false;
  let clientInitialized = false;
  let lastPublishedDiscoveryQuery: string | null = null;
  let confirmedDiscoveryHasRemote = false;
  let publishedRemoteToolNames = new Set<string>();
  let lastAppliedPublishedSeq = 0;
  let lastAppliedCompatSeq = 0;
  let generationDiscoverySeq = 0;
  const queued: QueuedMessage[] = [];
  const inFlight = new Map<string, InFlightRequest>();
  const idleTerminatingChildren = new WeakSet<ChildProcessWithoutNullStreams>();
  const inFlightRequestTimeoutMs = testOnlyDuration(
    'IMCODES_MEMORY_MCP_TEST_REQUEST_TIMEOUT_MS',
    IN_FLIGHT_REQUEST_TIMEOUT_MS,
  );
  const toolCallDefaultTimeoutMs = testOnlyDuration(
    'IMCODES_MEMORY_MCP_TEST_TOOL_CALL_TIMEOUT_MS',
    TOOL_CALL_DEFAULT_TIMEOUT_MS,
  );
  const toolCallTimeoutHeadroomMs = testOnlyDuration(
    'IMCODES_MEMORY_MCP_TEST_TOOL_TIMEOUT_HEADROOM_MS',
    TOOL_CALL_TIMEOUT_HEADROOM_MS,
  );
  const stableBackendUptimeMs = testOnlyDuration(
    'IMCODES_MEMORY_MCP_TEST_STABLE_UPTIME_MS',
    BACKEND_STABLE_UPTIME_MS,
  );
  const backendIdleTimeoutMs = testOnlyDuration(
    'IMCODES_MEMORY_MCP_TEST_BACKEND_IDLE_MS',
    BACKEND_IDLE_TIMEOUT_MS,
  );
  const owner: SessionResourceOwner | null = (() => {
    const sessionName = process.env.IMCODES_SESSION?.trim()
      || process.env.IMCODES_DAEMON_SESSION_NAME?.trim();
    const sessionInstanceId = process.env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]?.trim();
    const runtimeEpoch = process.env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]?.trim();
    return sessionName && sessionInstanceId && runtimeEpoch
      ? { sessionName, sessionInstanceId, runtimeEpoch }
      : null;
  })();
  const resourceRegistry = owner ? new SessionResourceRegistry() : null;
  const resourceId = owner ? `${MCP_RESOURCE_PREFIX.BOOTSTRAP}:${owner.runtimeEpoch}:${process.pid}` : null;
  const lifetime = sessionResourceLifetimeFromEnv(process.env);
  const lifecycleFields = {
    session: owner?.sessionName ?? process.env.IMCODES_SESSION?.trim() ?? process.env.IMCODES_DAEMON_SESSION_NAME?.trim(),
    sessionInstanceId: owner?.sessionInstanceId,
    runtimeEpoch: owner?.runtimeEpoch,
    resourceId: resourceId ?? undefined,
    ...(lifetime ? { lifetime } : {}),
  };
  const startedAt = Date.now();
  const registration = owner && resourceRegistry && resourceId
    ? resourceRegistry.register({
      resourceId,
      kind: SESSION_RESOURCE_KIND.MCP,
      owner,
      handle: { type: SESSION_RESOURCE_HANDLE_TYPE.PID, pid: process.pid },
      ...(lifetime ? { lifetime } : {}),
    }).catch((error: unknown) => {
      process.stderr.write(`[memory-mcp] bootstrap resource registration failed: ${error instanceof Error ? error.message : String(error)}\n`);
    })
    : Promise.resolve();

  const idKey = (id: JsonRpcId): string => `${typeof id}:${String(id)}`;

  const sendBackend = (message: JsonRpcMessage): boolean => {
    if (!backend?.stdin.writable) return false;
    backend.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  };

  const notifyWarning = (message: string) => {
    process.stderr.write(`[memory-mcp] ${message}\n`);
    if (clientInitialized) {
      writeMessage({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { level: 'warning', logger: 'imcodes-memory', data: message },
      });
    }
  };

  const clearIdleTimer = () => {
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  };

  const terminateBackend = (child: ChildProcessWithoutNullStreams) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 2_000);
    force.unref?.();
  };

  const extractSanitizedCatalog = (next: Tool[]): { sanitizedTools: Tool[]; remoteToolNames: Set<string> } => {
    const remoteToolNames = new Set<string>();
    const sanitizedTools = next.map((tool) => {
      const name = typeof tool.name === 'string' ? tool.name : '';
      const rawMeta = tool._meta && typeof tool._meta === 'object' && !Array.isArray(tool._meta)
        ? (tool._meta as Record<string, unknown>)
        : undefined;
      const markedRemote = rawMeta?.imcodesRemoteExtension === true;
      if (markedRemote || (name && !usingTestBackend && !staticBuiltinToolNames.has(name))) {
        if (name) remoteToolNames.add(name);
      }
      if (!rawMeta || !Object.prototype.hasOwnProperty.call(rawMeta, 'imcodesRemoteExtension')) {
        return tool;
      }
      const nextMeta = { ...rawMeta };
      delete nextMeta.imcodesRemoteExtension;
      const cleanedTool = { ...tool };
      if (Object.keys(nextMeta).length === 0) {
        delete cleanedTool._meta;
      } else {
        cleanedTool._meta = nextMeta;
      }
      return cleanedTool;
    });
    return { sanitizedTools, remoteToolNames };
  };

  const applyBackendToolsSnapshot = (next: Tool[]): { sanitizedTools: Tool[]; changed: boolean } => {
    const { sanitizedTools, remoteToolNames } = extractSanitizedCatalog(next);
    const changed = JSON.stringify(sanitizedTools) !== JSON.stringify(cachedTools);
    cachedTools = sanitizedTools;
    cachedRemoteToolNames = remoteToolNames;
    return { sanitizedTools, changed };
  };

  const clearRemoteSelectionOnDisconnect = () => {
    const before = cachedTools.length;
    const filtered = cachedTools.filter((tool) => {
      const name = typeof tool.name === 'string' ? tool.name : '';
      if (!name) return false;
      if (cachedRemoteToolNames.has(name) || publishedRemoteToolNames.has(name)) return false;
      return usingTestBackend || staticBuiltinToolNames.has(name);
    });
    if (filtered.length !== before) {
      cachedTools = filtered;
      if (clientInitialized) {
        writeMessage({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      }
    }
    const hasUnconfirmedInFlightWithRemoteCache = cachedRemoteToolNames.size > 0 && (
      [...inFlight.values()].some((req) => req.discovery?.activatesSelection && (req.discovery.seq ?? 0) > lastAppliedPublishedSeq)
      || queued.some((item) => item.discovery?.activatesSelection && (item.discovery.seq ?? 0) > lastAppliedPublishedSeq)
    );
    if (
      configuredMode === 'static_full'
      || confirmedDiscoveryHasRemote
      || hasUnconfirmedInFlightWithRemoteCache
    ) {
      lastPublishedDiscoveryQuery = null;
    }
    cachedRemoteToolNames.clear();
    confirmedDiscoveryHasRemote = false;
    publishedRemoteToolNames.clear();
  };

  const armIdleTimerIfIdle = () => {
    clearIdleTimer();
    if (shuttingDown || !backend || !backendReady || inFlight.size > 0 || queued.length > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (shuttingDown || !backend || !backendReady || inFlight.size > 0 || queued.length > 0) return;
      const child = backend;
      idleTerminatingChildren.add(child);
      backend = null;
      backendReady = false;
      clearRemoteSelectionOnDisconnect();
      restartAttempt = 0;
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
      if (stableBackendTimer) {
        clearTimeout(stableBackendTimer);
        stableBackendTimer = null;
      }
      terminateBackend(child);
    }, backendIdleTimeoutMs);
    idleTimer.unref?.();
  };

  const clearInFlight = (key: string): InFlightRequest | undefined => {
    const request = inFlight.get(key);
    if (!request) return undefined;
    clearTimeout(request.timer);
    inFlight.delete(key);
    return request;
  };

  const extractDiscoveryCallMeta = (message: JsonRpcMessage): DiscoveryCallMeta | undefined => {
    if (message.method !== 'tools/call') return undefined;
    const params = message.params;
    const name = params && typeof params === 'object' && typeof (params as { name?: unknown }).name === 'string'
      ? (params as { name: string }).name.trim().toLowerCase()
      : '';
    if (name !== 'mcp_tool_search' || !params || typeof params !== 'object') return undefined;
    const rawArgs = (params as { arguments?: unknown }).arguments;
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return undefined;
    const typedArgs = rawArgs as { query?: unknown; activate?: unknown; fallbackCall?: unknown };
    const query = typeof typedArgs.query === 'string' ? typedArgs.query.trim() : '';
    if (!query || typedArgs.activate === false) return undefined;
    return {
      query,
      hadFallback: Boolean(typedArgs.fallbackCall && typeof typedArgs.fallbackCall === 'object'),
      activatesSelection: true,
    };
  };

  const trackInFlight = (
    id: JsonRpcId,
    message: JsonRpcMessage,
    child: ChildProcessWithoutNullStreams,
    currentGeneration: number,
    discovery?: DiscoveryCallMeta,
  ) => {
    clearIdleTimer();
    const key = idKey(id);
    clearInFlight(key);
    const declaredToolTimeoutMs = requestedToolTimeoutMs(message);
    const timeoutMs = message.method === 'tools/call'
      ? (declaredToolTimeoutMs === null
          ? toolCallDefaultTimeoutMs
          : declaredToolTimeoutMs + toolCallTimeoutHeadroomMs)
      : inFlightRequestTimeoutMs;
    const timer = setTimeout(() => {
      const request = inFlight.get(key);
      if (!request || request.generation !== currentGeneration) return;
      inFlight.delete(key);
      writeMessage(errorResponse(id, -32002, 'memory_mcp_backend_request_timeout'));
      notifyWarning('backend request timed out; restarting it without replaying the request');
      if (backend === child) terminateBackend(child);
      armIdleTimerIfIdle();
    }, timeoutMs);
    timer.unref?.();
    const trackedDiscovery = discovery
      ? { ...discovery, seq: ++generationDiscoverySeq }
      : undefined;
    inFlight.set(key, {
      id,
      generation: currentGeneration,
      timer,
      ...(trackedDiscovery ? { discovery: trackedDiscovery } : {}),
    });
  };

  const flushQueued = () => {
    if (!backendReady) return;
    while (queued.length > 0) {
      const item = queued.shift();
      if (!item) break;
      if (item.timer) clearTimeout(item.timer);
      const id = requestId(item.message);
      const child = backend;
      if (id !== undefined && child) trackInFlight(id, item.message, child, generation, item.discovery);
      sendBackend(item.message);
    }
    armIdleTimerIfIdle();
  };

  const enqueue = (message: JsonRpcMessage, discovery?: DiscoveryCallMeta) => {
    const id = requestId(message);
    if (backendFatalError) {
      if (id !== undefined) writeMessage(errorResponse(id, BACKEND_FATAL_ERROR_CODE, backendFatalError));
      return;
    }
    if (queued.length >= MAX_QUEUED_REQUESTS) {
      if (id !== undefined) writeMessage(errorResponse(id, -32001, 'memory_mcp_backend_queue_full'));
      return;
    }
    clearIdleTimer();
    const item: QueuedMessage = { message, timer: null, ...(discovery ? { discovery } : {}) };
    if (id !== undefined) {
      item.timer = setTimeout(() => {
        const index = queued.indexOf(item);
        if (index >= 0) queued.splice(index, 1);
        writeMessage(errorResponse(id, -32002, 'memory_mcp_backend_unavailable'));
        armIdleTimerIfIdle();
      }, QUEUED_REQUEST_TIMEOUT_MS);
      item.timer.unref?.();
    }
    queued.push(item);
  };

  const ensureBackendStarted = () => {
    if (shuttingDown || backend || backendFatalError || restartTimer) return;
    startBackend();
  };

  const scheduleRestart = () => {
    if (shuttingDown || restartTimer) return;
    const delay = RESTART_DELAYS_MS[Math.min(restartAttempt, RESTART_DELAYS_MS.length - 1)];
    restartAttempt += 1;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      startBackend();
    }, delay);
    restartTimer.unref?.();
  };

  const startBackend = () => {
    if (shuttingDown || backend) return;
    generation += 1;
    generationDiscoverySeq = 0;
    lastAppliedPublishedSeq = 0;
    lastAppliedCompatSeq = 0;
    const currentGeneration = generation;
    const command = backendCommand();
    const child = spawn(command.command, command.args, {
      cwd: process.cwd(),
      env: {
        ...process.env,
        [IMCODES_MEMORY_MCP_BACKEND_ENV]: '1',
        [IMCODES_MCP_PARENT_PID_ENV]: String(process.pid),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    backend = child;
    backendReady = false;
    let childCallerEnvError: string | null = null;
    const initializeId = `__imcodes_bootstrap_${currentGeneration}_initialize`;
    const listId = `__imcodes_bootstrap_${currentGeneration}_tools`;
    const restoreDiscoveryId = `__imcodes_bootstrap_${currentGeneration}_restore_discovery`;
    const restoreListId = `__imcodes_bootstrap_${currentGeneration}_restore_tools`;
    let awaitingInitialRestore = false;

    startupTimer = setTimeout(() => {
      if (backend === child && !backendReady) {
        notifyWarning('backend startup exceeded 60s; restarting it without dropping the MCP connection');
        terminateBackend(child);
      }
    }, BACKEND_START_TIMEOUT_MS);
    startupTimer.unref?.();

    const completeCatalogReady = (next: Tool[]) => {
      const { changed } = applyBackendToolsSnapshot(next);
      backendReady = true;
      if (stableBackendTimer) clearTimeout(stableBackendTimer);
      stableBackendTimer = setTimeout(() => {
        if (backend === child && backendReady) restartAttempt = 0;
      }, stableBackendUptimeMs);
      stableBackendTimer.unref?.();
      if (startupTimer) clearTimeout(startupTimer);
      startupTimer = null;
      flushQueued();
      if (changed || currentGeneration > 1) {
        writeMessage({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      }
    };

    const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
    output.on('line', (line) => {
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(line) as JsonRpcMessage;
      } catch {
        notifyWarning('backend emitted invalid JSON; line discarded');
        return;
      }
      if (message.id === initializeId) {
        sendBackend({ jsonrpc: '2.0', method: 'notifications/initialized' });
        sendBackend({ jsonrpc: '2.0', id: listId, method: 'tools/list', params: {} });
        return;
      }
      if (message.id === listId || message.id === restoreListId) {
        const result = message.result;
        if (result && typeof result === 'object' && Array.isArray((result as { tools?: unknown }).tools)) {
          const next = (result as { tools: Tool[] }).tools;
          if (message.id === listId && !backendReady && lastPublishedDiscoveryQuery && !awaitingInitialRestore) {
            awaitingInitialRestore = true;
            sendBackend({
              jsonrpc: '2.0',
              id: restoreDiscoveryId,
              method: 'tools/call',
              params: {
                name: 'mcp_tool_search',
                arguments: { query: lastPublishedDiscoveryQuery, activate: true },
              },
            });
            return;
          }
          completeCatalogReady(next);
        } else {
          notifyWarning('backend returned an invalid tools catalog; restarting it');
          terminateBackend(child);
        }
        return;
      }
      if (message.id === restoreDiscoveryId) {
        sendBackend({ jsonrpc: '2.0', id: restoreListId, method: 'tools/list', params: {} });
        return;
      }
      if (message.method === 'notifications/tools/list_changed') {
        if (backendReady) {
          sendBackend({ jsonrpc: '2.0', id: listId, method: 'tools/list', params: {} });
        }
        return;
      }
      const id = requestId(message);
      if (id !== undefined) {
        const key = idKey(id);
        const settledRequest = clearInFlight(key);
        if (!settledRequest) {
          // The request already timed out (or belongs to a retired generation).
          // Never emit a second terminal response after the timeout.
          return;
        }
        const discovery = settledRequest.discovery;
        if (settledRequest.generation === generation && !message.error && message.result && typeof message.result === 'object') {
          const resultObj = message.result as Record<string, unknown>;
          if (Array.isArray(resultObj.tools)) {
            const { sanitizedTools } = applyBackendToolsSnapshot(resultObj.tools as Tool[]);
            resultObj.tools = sanitizedTools;
          }
          const meta = resultObj._meta && typeof resultObj._meta === 'object' && !Array.isArray(resultObj._meta)
            ? (resultObj._meta as Record<string, unknown>)
            : undefined;
          const hasAuthoritativeMeta = Boolean(meta && Object.prototype.hasOwnProperty.call(meta, 'imcodesPublishedQuery'));
          if (hasAuthoritativeMeta && meta) {
            const rawPublished = meta.imcodesPublishedQuery;
            const rawSeq = meta.imcodesPublishedSeq;
            const rawRemoteNames = meta.imcodesPublishedRemoteTools;
            const backendSeq = typeof rawSeq === 'number' && Number.isSafeInteger(rawSeq) ? rawSeq : undefined;
            if (backendSeq === undefined || backendSeq > lastAppliedPublishedSeq) {
              const nextRemoteNames = Array.isArray(rawRemoteNames)
                ? rawRemoteNames.filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
                : [];
              confirmedDiscoveryHasRemote = nextRemoteNames.length > 0;
              publishedRemoteToolNames = new Set(nextRemoteNames);
              lastPublishedDiscoveryQuery = configuredMode !== 'static_full'
                && !confirmedDiscoveryHasRemote
                && typeof rawPublished === 'string'
                && rawPublished.trim().length > 0
                ? rawPublished.trim()
                : null;
              if (backendSeq !== undefined) lastAppliedPublishedSeq = backendSeq;
            }
            delete meta.imcodesPublishedQuery;
            delete meta.imcodesPublishedSeq;
            delete meta.imcodesPublishedRemoteTools;
            if (Object.keys(meta).length === 0) {
              delete resultObj._meta;
            }
          } else if (
            !resultObj.isError
            && discovery?.activatesSelection
            && configuredMode !== 'static_full'
          ) {
            // Compatibility path only for non-error, confirmed built-in publications from a metadata-free backend.
            // Error/rejected responses without authoritative _meta MUST NEVER alter confirmed replay state or seq.
            const compatSeq = discovery.seq;
            if (compatSeq === undefined || compatSeq > lastAppliedCompatSeq) {
              const sc = resultObj.structuredContent as Record<string, unknown> | undefined;
              if (sc && sc.status !== 'error' && (Array.isArray(sc.publishedGroups) || Array.isArray(sc.published))) {
                const publishedGroups = Array.isArray(sc.publishedGroups)
                  ? sc.publishedGroups.filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
                  : [];
                const publishedTools = Array.isArray(sc.published)
                  ? sc.published.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
                  : [];
                if (publishedGroups.length > 0) {
                  const gid = publishedGroups[0]!.trim();
                  if (staticBuiltinGroupIds.has(gid) || usingTestBackend) {
                    lastPublishedDiscoveryQuery = `group:${gid}`;
                    confirmedDiscoveryHasRemote = false;
                    publishedRemoteToolNames.clear();
                  }
                } else if (publishedTools.length > 0) {
                  const chosen = publishedTools[0]!.trim();
                  const isKnownBuiltin = usingTestBackend
                    ? (!cachedRemoteToolNames.has(chosen) && !publishedRemoteToolNames.has(chosen))
                    : staticBuiltinToolNames.has(chosen);
                  if (isKnownBuiltin) {
                    lastPublishedDiscoveryQuery = chosen;
                    confirmedDiscoveryHasRemote = false;
                    publishedRemoteToolNames.clear();
                  }
                } else {
                  lastPublishedDiscoveryQuery = null;
                  confirmedDiscoveryHasRemote = false;
                  publishedRemoteToolNames.clear();
                }
                if (compatSeq !== undefined) lastAppliedCompatSeq = compatSeq;
              }
            }
          }
        }
      }
      writeMessage(message);
      armIdleTimerIfIdle();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const text = String(chunk);
      // Exit code 2 is reserved for deterministic caller-environment
      // rejection. Preserve its bounded, already-redacted reason so the
      // bootstrap can stop the retry loop and return an actionable RPC error.
      for (const line of text.split(/\r?\n/)) {
        const match = /^\[memory-mcp\] fail-fast:\s*(.+)$/.exec(line.trim());
        if (match) childCallerEnvError = match[1]!.slice(0, 500);
      }
      process.stderr.write(chunk);
    });
    child.on('error', (error) => notifyWarning(`backend process error: ${error.message}`));
    child.on('exit', (code, signal) => {
      output.close();
      const idleReaped = idleTerminatingChildren.has(child);
      const deterministicFailure = !idleReaped && code === BACKEND_CALLER_ENV_EXIT_CODE;
      appendMcpLifecycleEvent(MCP_LIFECYCLE_EVENT.BACKEND_EXIT, {
        ...lifecycleFields,
        backendPid: child.pid,
        generation: currentGeneration,
        code,
        signal,
        expected: shuttingDown || idleReaped || backend !== child,
        ...(idleReaped ? { reason: 'idle_timeout' } : {}),
        ...(deterministicFailure ? {
          reason: 'caller_env_rejected',
          error: childCallerEnvError ?? 'caller environment rejected',
        } : {}),
      });
      if (backend !== child) return;
      clearIdleTimer();
      backend = null;
      backendReady = false;
      clearRemoteSelectionOnDisconnect();
      if (deterministicFailure) {
        backendFatalError = `memory_mcp_backend_caller_rejected: ${childCallerEnvError ?? 'caller environment rejected'}`;
        notifyWarning(`backend rejected caller environment; automatic restart disabled: ${childCallerEnvError ?? 'caller environment rejected'}`);
      }
      for (const request of inFlight.values()) {
        clearTimeout(request.timer);
        writeMessage(errorResponse(
          request.id,
          deterministicFailure ? BACKEND_FATAL_ERROR_CODE : -32003,
          deterministicFailure ? backendFatalError! : 'memory_mcp_backend_restarted',
        ));
      }
      inFlight.clear();
      if (deterministicFailure) {
        if (startupTimer) clearTimeout(startupTimer);
        startupTimer = null;
        if (stableBackendTimer) clearTimeout(stableBackendTimer);
        stableBackendTimer = null;
        for (const item of queued.splice(0)) {
          if (item.timer) clearTimeout(item.timer);
          const id = requestId(item.message);
          if (id !== undefined) writeMessage(errorResponse(id, BACKEND_FATAL_ERROR_CODE, backendFatalError!));
        }
        return;
      }
      if (startupTimer) clearTimeout(startupTimer);
      startupTimer = null;
      if (stableBackendTimer) clearTimeout(stableBackendTimer);
      stableBackendTimer = null;
      if (!shuttingDown) {
        notifyWarning(`backend exited (${signal ?? code ?? 'unknown'}); reconnecting automatically`);
        scheduleRestart();
      }
    });
    sendBackend({
      jsonrpc: '2.0',
      id: initializeId,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'imcodes-memory-bootstrap', version: '0.1.0' },
      },
    });
  };

  let exitLogged = false;
  const logExit = (reason: McpBootstrapExitReason, extra: Record<string, unknown> = {}) => {
    if (exitLogged) return;
    exitLogged = true;
    const message = `bootstrap exiting: ${reason}`;
    process.stderr.write(`[memory-mcp] ${message}\n`);
    appendMcpLifecycleEvent(MCP_LIFECYCLE_EVENT.BOOTSTRAP_EXIT, {
      ...lifecycleFields,
      reason,
      ppid: process.ppid,
      startParentPid: MCP_PROCESS_START_PARENT_PID,
      uptimeMs: Date.now() - startedAt,
      ...extra,
    });
  };

  const shutdown = async (releaseOwnResource = true) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearIdleTimer();
    if (restartTimer) clearTimeout(restartTimer);
    if (startupTimer) clearTimeout(startupTimer);
    if (stableBackendTimer) clearTimeout(stableBackendTimer);
    for (const item of queued.splice(0)) if (item.timer) clearTimeout(item.timer);
    for (const request of inFlight.values()) clearTimeout(request.timer);
    inFlight.clear();
    const child = backend;
    backend = null;
    if (child) terminateBackend(child);
    await registration;
    if (releaseOwnResource && owner && resourceRegistry && resourceId) {
      await resourceRegistry.releaseResource(
        resourceId,
        owner,
        SESSION_RESOURCE_RELEASE_REASON.SESSION_COMPLETED,
      ).catch(() => {});
    }
  };

  const declaredParentPid = Number(process.env[IMCODES_MCP_PARENT_PID_ENV]);
  const configuredParentPollMs = Number(process.env.IMCODES_MCP_PARENT_POLL_MS);
  installMcpStdioLifecycle({
    stdin: process.stdin,
    stdout: process.stdout,
    shutdown,
    exit: (code) => process.exit(code),
    getParentPid: () => process.ppid,
    initialParentPid: MCP_PROCESS_START_PARENT_PID,
    ...(Number.isSafeInteger(declaredParentPid) && declaredParentPid > 0
      ? { expectedParentPid: declaredParentPid }
      : {}),
    onArmed: (parentPid) => {
      process.stderr.write(`[memory-mcp] parent liveness guard armed (parent=${parentPid})\n`);
    },
    onShutdown: (reason, detail) => logExit(reason, { observedParentPid: detail.parentPid }),
    ...(Number.isFinite(configuredParentPollMs) && configuredParentPollMs > 0
      ? { parentPollMs: configuredParentPollMs }
      : {}),
  });

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', (line) => {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      writeMessage(errorResponse(null, -32700, 'Parse error'));
      return;
    }
    const id = requestId(message);
    if (message.method === 'initialize' && id !== undefined) {
      const response = serverInfo((message.params as { protocolVersion?: unknown } | undefined)?.protocolVersion);
      response.id = id;
      writeMessage(response);
      return;
    }
    if (message.method === 'notifications/initialized') {
      clientInitialized = true;
      return;
    }
    if (message.method === 'ping' && id !== undefined) {
      writeMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (message.method === 'tools/call' && id !== undefined) {
      const params = message.params;
      const name = params && typeof params === 'object' && typeof (params as { name?: unknown }).name === 'string'
        ? (params as { name: string }).name.trim().toLowerCase()
        : '';
      if (RETIRED_SUPERVISION_MCP_TOOL_SET.has(name)) {
        const result = {
          status: 'error',
          reason: 'retired',
          error: RETIRED_SUPERVISION_MCP_MESSAGE,
        };
        writeMessage({ jsonrpc: '2.0', id, result: {
          isError: true,
          structuredContent: result,
          content: [{ type: 'text', text: JSON.stringify(result) }],
        } });
        return;
      }
    }
    if (message.method === 'tools/list' && id !== undefined) {
      // Before hydration this is the immutable generated catalog and therefore
      // never waits on the heavy graph. Once the backend is healthy, ask it
      // directly so a discovery-triggered publication cannot race a stale
      // cached reply between list_changed and our private refresh.
      const child = backend;
      if (backendReady && child && sendBackend(message)) {
        trackInFlight(id, message, child, generation);
      } else {
        writeMessage({ jsonrpc: '2.0', id, result: { tools: cachedTools } });
      }
      return;
    }
    // Newer clients may probe an unsupported protocol before initialize
    // (e.g. server/discover). Reply immediately so they can negotiate MCP's
    // supported initialize path instead of timing out on the heavy backend.
    // Known tools/call retains its existing queued-startup contract.
    if (!clientInitialized && id !== undefined && message.method !== 'tools/call') {
      writeMessage(errorResponse(id, -32601, 'Method not found'));
      return;
    }
    const discoveryMeta = extractDiscoveryCallMeta(message);
    clearIdleTimer();
    const child = backend;
    if (backendReady && child && sendBackend(message)) {
      if (id !== undefined) trackInFlight(id, message, child, generation, discoveryMeta);
      else armIdleTimerIfIdle();
      return;
    }
    enqueue(message, discoveryMeta);
    ensureBackendStarted();
  });
  input.on('close', () => {
    logExit(MCP_BOOTSTRAP_EXIT_REASON.STDIN_CLOSE);
    void shutdown();
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    // A registry orphan sweep holds the registry lock while signalling us.
    // Do not contend for that same lock; the sweeping owner removes the row.
    process.once(signal, () => {
      logExit(MCP_BOOTSTRAP_EXIT_REASON[signal]);
      void shutdown(false).finally(() => process.exit(0));
    });
  }
  // This process IS the host's MCP transport: dying on a stray exception closes
  // it for the rest of the host's life (a loaded Codex thread never respawns
  // it). Record the fault and keep serving; stdin EOF / parent loss still end
  // the process through the lifecycle guard.
  process.on('uncaughtException', (error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[memory-mcp] bootstrap uncaught exception (kept alive): ${message}\n`);
    appendMcpLifecycleEvent(MCP_LIFECYCLE_EVENT.BOOTSTRAP_FAULT, {
      ...lifecycleFields,
      reason: MCP_BOOTSTRAP_EXIT_REASON.UNCAUGHT_EXCEPTION,
      error: message.slice(0, 500),
    });
  });
  process.on('unhandledRejection', (error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[memory-mcp] bootstrap unhandled rejection (kept alive): ${message}\n`);
    appendMcpLifecycleEvent(MCP_LIFECYCLE_EVENT.BOOTSTRAP_FAULT, {
      ...lifecycleFields,
      reason: MCP_BOOTSTRAP_EXIT_REASON.UNHANDLED_REJECTION,
      error: message.slice(0, 500),
    });
  });
}
