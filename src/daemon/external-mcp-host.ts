import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import * as net from 'node:net';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_MAX_SOURCES_PER_NODE,
  EXTERNAL_MCP_MAX_TOOLS_PER_NODE,
  EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE,
  EXTERNAL_MCP_PROTOCOL_VERSION,
  EXTERNAL_MCP_SOURCE_ID_PATTERN,
  EXTERNAL_MCP_TOOL_NAME_PATTERN,
  canonicalJsonStringify,
  clampExternalMcpTimeoutMs,
  validateExternalMcpCatalogFrame,
  validateExternalMcpInvokeFrame,
  validateExternalMcpJsonSchema,
  validateExternalMcpResultFrame,
  type ExternalMcpCatalogFrame,
  type ExternalMcpResultFrame,
  type ExternalMcpSourceCatalog,
  type ExternalMcpToolEntry,
} from '../../shared/external-mcp.js';
import {
  EXTERNAL_MCP_CONNECT_TIMEOUT_MS,
  EXTERNAL_MCP_LIST_TIMEOUT_MS,
  EXTERNAL_MCP_LOCAL_METHOD,
  EXTERNAL_MCP_MAX_CONCURRENT_INVOKES,
  EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES,
  EXTERNAL_MCP_MAX_RESPONSE_BYTES,
  EXTERNAL_MCP_MAX_SCAN_ENTRIES,
  EXTERNAL_MCP_REFRESH_INTERVAL_MS,
  resolveExternalMcpDescriptorPath,
  resolveExternalMcpDir,
  resolveExternalMcpEndpoint,
  sanitizeUtf16Text,
  validateExternalMcpDescriptor,
  type ExternalMcpDescriptor,
  type ExternalMcpRegistration,
} from '../../shared/external-mcp-local.js';
import {
  getCurrentUnixUid,
  isPidAliveOnHost,
  readBoundedRegularFileNoFollow,
  verifySecureExternalMcpDir,
} from '../external-mcp/fs-security.js';
import { inspectLocalExternalMcpProviders, loadRawExternalMcpRegistrations } from '../external-mcp/registry.js';
import {
  createBridgeFromRegistration,
  type StandardMcpExternalBridgeHandle,
} from '../external-mcp/standard-mcp-bridge.js';
import logger from '../util/logger.js';

export interface ExternalMcpHostOptions {
  /** Override discovery directory (empty string disables). */
  dirOverride?: string;
  /** Scan / reconciliation interval in ms (defaults to 5000). */
  refreshIntervalMs?: number;
  /** Whether to supervise declarative `registrations/*.json` via in-process bridges (default: true). */
  superviseRegistrations?: boolean;
  /** Send a catalog or result frame over the active daemon WS link. */
  send: (frame: ExternalMcpCatalogFrame | ExternalMcpResultFrame) => boolean | void;
}

interface DiscoveredSourceRecord {
  descriptor: ExternalMcpDescriptor;
  endpoint: string;
  catalog: ExternalMcpSourceCatalog;
}

interface SupervisedBridgeEntry {
  digest: string;
  handle: StandardMcpExternalBridgeHandle | null;
  retryAfter: number;
  backoffMs: number;
}

const MAX_SUPERVISE_BACKOFF_MS = 60_000;
const INITIAL_SUPERVISE_BACKOFF_MS = 2_000;

let activeExternalMcpHost: ExternalMcpHost | null = null;

export function setActiveExternalMcpHost(host: ExternalMcpHost | null): void {
  activeExternalMcpHost = host;
}

export function getActiveExternalMcpHost(): ExternalMcpHost | null {
  return activeExternalMcpHost;
}

function queryLocalIpc(
  endpoint: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let socket: net.Socket | null = null;
    let timer: NodeJS.Timeout | null = null;
    let buffer = '';
    const requestId = typeof payload.id === 'string' ? payload.id : '';

    const finish = (outcome: { ok: true; result: unknown } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (socket && !socket.destroyed) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
      resolve(outcome);
    };

    const onAbort = () => finish({ ok: false, error: 'invoke_cancelled' });
    if (signal?.aborted) {
      finish({ ok: false, error: 'invoke_cancelled' });
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      finish({ ok: false, error: 'ipc_timeout' });
    }, Math.max(100, timeoutMs));
    timer.unref?.();

    const connectTimer = setTimeout(() => {
      finish({ ok: false, error: 'ipc_connect_timeout' });
    }, Math.min(EXTERNAL_MCP_CONNECT_TIMEOUT_MS, Math.max(100, timeoutMs)));
    connectTimer.unref?.();

    try {
      socket = net.createConnection(endpoint);
    } catch {
      clearTimeout(connectTimer);
      finish({ ok: false, error: 'ipc_connect_failed' });
      return;
    }

    socket.once('connect', () => {
      clearTimeout(connectTimer);
      try {
        socket!.write(`${JSON.stringify(payload)}\n`);
      } catch {
        finish({ ok: false, error: 'ipc_write_failed' });
      }
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer, 'utf8') > EXTERNAL_MCP_MAX_RESPONSE_BYTES + 1) {
        finish({ ok: false, error: 'response_too_large' });
        return;
      }
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        finish({ ok: false, error: 'invalid_ipc_json' });
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        finish({ ok: false, error: 'invalid_ipc_response' });
        return;
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.version !== EXTERNAL_MCP_PROTOCOL_VERSION || obj.id !== requestId) {
        finish({ ok: false, error: 'ipc_response_mismatch' });
        return;
      }
      if (obj.ok === true) {
        finish({ ok: true, result: obj.result });
      } else {
        const errText = typeof obj.error === 'string' && obj.error.trim() ? obj.error.trim() : 'ipc_error';
        finish({ ok: false, error: errText });
      }
    });

    socket.once('error', () => {
      clearTimeout(connectTimer);
      finish({ ok: false, error: 'ipc_connection_error' });
    });

    socket.once('close', () => {
      clearTimeout(connectTimer);
      if (!settled) {
        finish({ ok: false, error: 'ipc_closed_before_reply' });
      }
    });
  });
}

function parseSourceCatalogFromToolsList(
  descriptor: ExternalMcpDescriptor,
  rawResult: unknown,
  remainingToolBudget: number,
  seenToolNames: Set<string>,
): ExternalMcpSourceCatalog | null {
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) return null;
  const obj = rawResult as Record<string, unknown>;
  const rawTools = Array.isArray(obj.tools) ? obj.tools : null;
  if (!rawTools) return null;

  let groupSummary = descriptor.groupSummary;
  let groupAliases = descriptor.groupAliases;
  if (obj.group && typeof obj.group === 'object' && !Array.isArray(obj.group)) {
    const grp = obj.group as Record<string, unknown>;
    if (grp.id !== undefined && grp.id !== descriptor.groupId) {
      return null;
    }
    if (typeof grp.summary === 'string') {
      const cleaned = sanitizeUtf16Text(grp.summary, 240);
      if (cleaned) groupSummary = cleaned;
    }
    if (Array.isArray(grp.aliases)) {
      const next: string[] = [];
      const seen = new Set<string>();
      for (const item of grp.aliases) {
        if (typeof item !== 'string') continue;
        const cleaned = sanitizeUtf16Text(item, 64);
        if (cleaned && !seen.has(cleaned.toLowerCase())) {
          seen.add(cleaned.toLowerCase());
          next.push(cleaned);
        }
      }
      groupAliases = next.length > 0 ? next : undefined;
    }
  }

  const cap = Math.min(EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE, remainingToolBudget);
  const tools: ExternalMcpToolEntry[] = [];
  for (const rawTool of rawTools) {
    if (tools.length >= cap) break;
    if (!rawTool || typeof rawTool !== 'object' || Array.isArray(rawTool)) continue;
    const t = rawTool as Record<string, unknown>;
    const name = typeof t.name === 'string' ? t.name : '';
    if (!EXTERNAL_MCP_TOOL_NAME_PATTERN.test(name) || seenToolNames.has(name)) continue;
    const description = typeof t.description === 'string' ? sanitizeUtf16Text(t.description, 1024) : '';
    if (!description) continue;
    const schemaCheck = validateExternalMcpJsonSchema(t.inputSchema, true);
    if (!schemaCheck.ok) continue;
    let accessClass: ExternalMcpToolEntry['accessClass'];
    if (t.accessClass === undefined) {
      accessClass = EXTERNAL_MCP_ACCESS_CLASS.EXECUTE;
    } else if (t.accessClass === EXTERNAL_MCP_ACCESS_CLASS.VIEW || t.accessClass === EXTERNAL_MCP_ACCESS_CLASS.EXECUTE) {
      accessClass = t.accessClass;
    } else {
      continue;
    }
    seenToolNames.add(name);
    tools.push({
      name,
      description,
      inputSchema: schemaCheck.value,
      accessClass,
    });
  }

  return {
    sourceId: descriptor.sourceId,
    group: {
      id: descriptor.groupId,
      summary: groupSummary,
      ...(groupAliases ? { aliases: groupAliases } : {}),
    },
    tools,
  };
}

/**
 * Local FULL daemon External MCP host.
 *
 * Supervises declarative registrations under `<dir>/registrations/*.json` via in-process
 * `createStandardMcpExternalBridge` instances, discovers live local v1 IPC providers under
 * `<dir>/*.json` with full symlink/UID/PID/schema verification, publishes
 * `external_mcp.catalog`, and proxies `external_mcp.invoke` -> `external_mcp.result`.
 */
export class ExternalMcpHost {
  private readonly dirOverride?: string;
  private readonly refreshIntervalMs: number;
  private readonly superviseRegistrations: boolean;
  private readonly send: ExternalMcpHostOptions['send'];

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private refreshInFlight: Promise<void> | null = null;
  private lastPublishedDigest: string | null = null;
  private activeInvokes = 0;

  private readonly discoveredBySource = new Map<string, DiscoveredSourceRecord>();
  private readonly supervisedBridges = new Map<string, SupervisedBridgeEntry>();
  private readonly inflightControllers = new Set<AbortController>();

  constructor(options: ExternalMcpHostOptions) {
    this.dirOverride = options.dirOverride;
    this.refreshIntervalMs = options.refreshIntervalMs ?? EXTERNAL_MCP_REFRESH_INTERVAL_MS;
    this.superviseRegistrations = options.superviseRegistrations ?? true;
    this.send = options.send;
  }

  getCatalogSnapshot(): ExternalMcpCatalogFrame {
    const sources = [...this.discoveredBySource.values()]
      .sort((a, b) => a.descriptor.sourceId.localeCompare(b.descriptor.sourceId))
      .map((entry) => entry.catalog);
    return {
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources,
    };
  }

  start(): void {
    if (this.running) return;
    const dir = resolveExternalMcpDir({ dirOverride: this.dirOverride });
    if (!dir) return;
    this.running = true;
    void this.refreshNow();
    this.timer = setInterval(() => {
      void this.refreshNow();
    }, this.refreshIntervalMs);
    this.timer.unref?.();
  }

  /** Force an immediate catalog publish (used on WS reconnect / open). */
  publishCatalogNow(): void {
    this.lastPublishedDigest = null;
    const frame = this.getCatalogSnapshot();
    const validated = validateExternalMcpCatalogFrame(frame);
    if (!validated.ok) return;
    const digest = createHash('sha256').update(canonicalJsonStringify(validated.value)).digest('hex');
    this.lastPublishedDigest = digest;
    try {
      this.send(validated.value);
    } catch {
      // Ignore send errors while socket transitions.
    }
    if (this.running) {
      void this.refreshNow();
    }
  }

  cancelInflight(): void {
    for (const controller of this.inflightControllers) {
      try { controller.abort(new Error('ws_disconnected')); } catch { /* ignore */ }
    }
    this.inflightControllers.clear();
  }

  async refreshNow(): Promise<void> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = (async () => {
      const dir = resolveExternalMcpDir({ dirOverride: this.dirOverride });
      if (!dir) return;
      if (this.superviseRegistrations) {
        await this.reconcileRegistrations(dir);
      }
      await this.scanAndPublish(dir);
    })().finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.cancelInflight();
    const bridges = [...this.supervisedBridges.values()];
    this.supervisedBridges.clear();
    await Promise.allSettled(bridges.map((entry) => entry.handle?.stop()));
    this.discoveredBySource.clear();
    this.lastPublishedDigest = null;
    try {
      this.send({
        type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
        version: EXTERNAL_MCP_PROTOCOL_VERSION,
        sources: [],
      });
    } catch {
      // Best-effort clear on shutdown.
    }
  }

  private async reconcileRegistrations(dir: string): Promise<void> {
    const registrations = await loadRawExternalMcpRegistrations({ dir });
    const desired = new Map<string, { reg: ExternalMcpRegistration; digest: string }>();
    for (const reg of registrations.slice(0, EXTERNAL_MCP_MAX_SOURCES_PER_NODE)) {
      const digest = createHash('sha256').update(canonicalJsonStringify(reg)).digest('hex');
      desired.set(reg.sourceId, { reg, digest });
    }

    for (const [sourceId, existing] of [...this.supervisedBridges.entries()]) {
      const next = desired.get(sourceId);
      if (!next || next.digest !== existing.digest) {
        this.supervisedBridges.delete(sourceId);
        try { await existing.handle?.stop(); } catch { /* ignore */ }
      }
    }

    const now = Date.now();
    const liveProviders = await inspectLocalExternalMcpProviders({ dir });
    const liveExternalSourceIds = new Set(
      liveProviders
        .filter((p) => p.pidAlive && p.endpointPresent && p.descriptor.pid !== process.pid)
        .map((p) => p.sourceId),
    );
    for (const [sourceId, { reg, digest }] of desired) {
      const existing = this.supervisedBridges.get(sourceId);
      if (existing?.handle && existing.digest === digest) continue;
      if (!existing?.handle && liveExternalSourceIds.has(sourceId)) {
        // Respect an external `imcodes external-mcp serve` process already owning this endpoint.
        continue;
      }
      if (existing && now < existing.retryAfter) continue;
      const backoffMs = existing
        ? Math.min(existing.backoffMs * 2, MAX_SUPERVISE_BACKOFF_MS)
        : INITIAL_SUPERVISE_BACKOFF_MS;
      try {
        const handle = await createBridgeFromRegistration(reg, dir);
        this.supervisedBridges.set(sourceId, {
          digest,
          handle,
          retryAfter: 0,
          backoffMs: INITIAL_SUPERVISE_BACKOFF_MS,
        });
      } catch (err) {
        logger.warn({ sourceId, error: err instanceof Error ? err.message : String(err) }, 'ExternalMcpHost failed to start registered bridge');
        this.supervisedBridges.set(sourceId, {
          digest,
          handle: null,
          retryAfter: now + backoffMs,
          backoffMs,
        });
      }
    }
  }

  private async scanAndPublish(dir: string): Promise<void> {
    const dirCheck = await verifySecureExternalMcpDir(dir);
    if (!dirCheck.ok) {
      this.updateDiscoveredAndPublish(new Map());
      return;
    }

    let entries: string[];
    try {
      entries = await readdir(dirCheck.dir);
    } catch {
      this.updateDiscoveredAndPublish(new Map());
      return;
    }

    const uid = getCurrentUnixUid();
    const sorted = [...entries].sort().slice(0, EXTERNAL_MCP_MAX_SCAN_ENTRIES);
    const nextDiscovered = new Map<string, DiscoveredSourceRecord>();
    const seenToolNames = new Set<string>();
    let totalTools = 0;

    for (const name of sorted) {
      if (nextDiscovered.size >= EXTERNAL_MCP_MAX_SOURCES_PER_NODE) break;
      if (totalTools >= EXTERNAL_MCP_MAX_TOOLS_PER_NODE) break;
      if (!name.endsWith('.json')) continue;
      const expectedSourceId = name.slice(0, -'.json'.length);
      if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(expectedSourceId)) continue;

      const descriptorPath = resolveExternalMcpDescriptorPath(dirCheck.dir, expectedSourceId);
      const endpoint = resolveExternalMcpEndpoint(dirCheck.dir, expectedSourceId);
      if (!descriptorPath || !endpoint) continue;

      const read = await readBoundedRegularFileNoFollow(descriptorPath, EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES, uid);
      if (!read.ok) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(read.bytes.toString('utf8'));
      } catch {
        continue;
      }
      const descCheck = validateExternalMcpDescriptor(parsed);
      if (!descCheck.ok || descCheck.value.sourceId !== expectedSourceId) continue;
      if (!isPidAliveOnHost(descCheck.value.pid)) continue;

      if (process.platform !== 'win32') {
        try {
          const st = await lstat(endpoint);
          if (st.isSymbolicLink() || !st.isSocket() || (uid !== null && st.uid !== uid)) continue;
        } catch {
          continue;
        }
      }

      const listRes = await queryLocalIpc(
        endpoint,
        {
          version: EXTERNAL_MCP_PROTOCOL_VERSION,
          id: `list_${randomUUID()}`,
          method: EXTERNAL_MCP_LOCAL_METHOD.TOOLS_LIST,
        },
        EXTERNAL_MCP_LIST_TIMEOUT_MS,
      );
      if (!listRes.ok) continue;

      const remainingBudget = EXTERNAL_MCP_MAX_TOOLS_PER_NODE - totalTools;
      const catalog = parseSourceCatalogFromToolsList(descCheck.value, listRes.result, remainingBudget, seenToolNames);
      if (!catalog || catalog.tools.length === 0) continue;

      totalTools += catalog.tools.length;
      nextDiscovered.set(expectedSourceId, {
        descriptor: descCheck.value,
        endpoint,
        catalog,
      });
    }

    this.updateDiscoveredAndPublish(nextDiscovered);
  }

  private updateDiscoveredAndPublish(next: Map<string, DiscoveredSourceRecord>): void {
    this.discoveredBySource.clear();
    for (const [k, v] of next) {
      this.discoveredBySource.set(k, v);
    }
    const frame = this.getCatalogSnapshot();
    const validated = validateExternalMcpCatalogFrame(frame);
    if (!validated.ok) return;
    const digest = createHash('sha256').update(canonicalJsonStringify(validated.value)).digest('hex');
    if (digest === this.lastPublishedDigest) return;
    this.lastPublishedDigest = digest;
    try {
      this.send(validated.value);
    } catch {
      // Ignore send errors while socket transitions.
    }
  }

  /** Handle an inbound `external_mcp.invoke` command and emit `external_mcp.result`. */
  async handleInvoke(rawCmd: Record<string, unknown>): Promise<void> {
    const validated = validateExternalMcpInvokeFrame(rawCmd);
    if (!validated.ok) {
      const correlationId = typeof rawCmd.correlationId === 'string' ? rawCmd.correlationId : '';
      if (correlationId) {
        this.emitError(correlationId, validated.error, 0);
      }
      return;
    }
    const frame = validated.value;
    const startedAt = Date.now();
    const record = this.discoveredBySource.get(frame.sourceId);
    if (!record) {
      this.emitError(frame.correlationId, 'external_mcp_source_not_found', Date.now() - startedAt);
      return;
    }
    if (!record.catalog.tools.some((tool) => tool.name === frame.toolName)) {
      this.emitError(frame.correlationId, 'external_mcp_tool_not_found', Date.now() - startedAt);
      return;
    }
    if (!isPidAliveOnHost(record.descriptor.pid)) {
      this.emitError(frame.correlationId, 'external_mcp_provider_offline', Date.now() - startedAt);
      return;
    }
    if (process.platform !== 'win32') {
      try {
        const st = await lstat(record.endpoint);
        const uid = getCurrentUnixUid();
        if (st.isSymbolicLink() || !st.isSocket() || (uid !== null && st.uid !== uid)) {
          this.emitError(frame.correlationId, 'external_mcp_endpoint_insecure', Date.now() - startedAt);
          return;
        }
      } catch {
        this.emitError(frame.correlationId, 'external_mcp_provider_offline', Date.now() - startedAt);
        return;
      }
    }
    if (this.activeInvokes >= EXTERNAL_MCP_MAX_CONCURRENT_INVOKES) {
      this.emitError(frame.correlationId, 'too_many_concurrent_invokes', Date.now() - startedAt);
      return;
    }

    const controller = new AbortController();
    this.inflightControllers.add(controller);
    this.activeInvokes += 1;
    try {
      const timeoutMs = clampExternalMcpTimeoutMs(frame.timeoutMs);
      const outcome = await queryLocalIpc(
        record.endpoint,
        {
          version: EXTERNAL_MCP_PROTOCOL_VERSION,
          id: frame.correlationId,
          method: EXTERNAL_MCP_LOCAL_METHOD.TOOLS_CALL,
          params: {
            toolName: frame.toolName,
            arguments: frame.arguments,
            timeoutMs,
          },
        },
        timeoutMs,
        controller.signal,
      );
      const durationMs = Date.now() - startedAt;
      if (!outcome.ok) {
        this.emitError(frame.correlationId, outcome.error, durationMs);
        return;
      }
      const candidate: Record<string, unknown> = {
        type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
        correlationId: frame.correlationId,
        ok: true,
        result: outcome.result,
        durationMs,
      };
      const validResult = validateExternalMcpResultFrame(candidate);
      if (!validResult.ok) {
        this.emitError(frame.correlationId, validResult.error, durationMs);
        return;
      }
      this.send(validResult.value);
    } finally {
      this.inflightControllers.delete(controller);
      this.activeInvokes = Math.max(0, this.activeInvokes - 1);
    }
  }

  private emitError(correlationId: string, error: string, durationMs: number): void {
    const safeError = error.trim().slice(0, 512) || 'external_mcp_error';
    try {
      this.send({
        type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
        correlationId,
        ok: false,
        error: safeError,
        durationMs: Math.max(0, durationMs),
      });
    } catch {
      // Ignore send errors on disconnect.
    }
  }
}
