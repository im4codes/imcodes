import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import * as net from 'node:net';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_MAX_ALIASES_PER_GROUP,
  EXTERNAL_MCP_MAX_CATALOG_BYTES,
  EXTERNAL_MCP_MAX_DESCRIPTION_LENGTH,
  EXTERNAL_MCP_MAX_SOURCES_PER_NODE,
  EXTERNAL_MCP_MAX_SUMMARY_LENGTH,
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
  EXTERNAL_MCP_MAX_GROUP_ALIAS_BYTES,
  EXTERNAL_MCP_MAX_RESPONSE_BYTES,
  EXTERNAL_MCP_MAX_SCAN_ENTRIES,
  EXTERNAL_MCP_REFRESH_INTERVAL_MS,
  compareAsciiCodeUnits,
  resolveExternalMcpDescriptorPath,
  resolveExternalMcpDir,
  resolveExternalMcpEndpoint,
  sanitizeExternalMcpErrorCode,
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
import { createBoundedNdjsonLineReader } from '../external-mcp/ndjson-reader.js';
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
  /** Send a catalog or result frame over the active daemon WS link. Return false when unsent so publish retries. */
  send: (frame: ExternalMcpCatalogFrame | ExternalMcpResultFrame) => boolean | void;
  /** Optional reconnect backoff overrides passed to supervised bridges. */
  reconnectInitialDelayMs?: number;
  reconnectMaxDelayMs?: number;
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
const utf8Encoder = new TextEncoder();

let activeExternalMcpHost: ExternalMcpHost | null = null;

export function setActiveExternalMcpHost(host: ExternalMcpHost | null): void {
  activeExternalMcpHost = host;
}

export function getActiveExternalMcpHost(): ExternalMcpHost | null {
  return activeExternalMcpHost;
}

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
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
    const lineReader = createBoundedNdjsonLineReader(EXTERNAL_MCP_MAX_RESPONSE_BYTES);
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

    socket.on('data', (chunk: Buffer) => {
      const { lines, overflowed } = lineReader.push(chunk);
      if (overflowed) {
        finish({ ok: false, error: 'response_too_large' });
        return;
      }
      if (lines.length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(lines[0]!);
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
        const errText = sanitizeExternalMcpErrorCode(obj.error, 'ipc_error');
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

function parseCandidateCatalogFromToolsList(
  descriptor: ExternalMcpDescriptor,
  rawResult: unknown,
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
      const cleaned = sanitizeUtf16Text(grp.summary, EXTERNAL_MCP_MAX_SUMMARY_LENGTH);
      if (cleaned) groupSummary = cleaned;
    }
    if (Array.isArray(grp.aliases)) {
      const next: string[] = [];
      const seen = new Set<string>();
      for (const item of grp.aliases) {
        if (next.length >= EXTERNAL_MCP_MAX_ALIASES_PER_GROUP) break;
        if (typeof item !== 'string') continue;
        if (utf8ByteLength(item) > EXTERNAL_MCP_MAX_GROUP_ALIAS_BYTES) continue;
        const cleaned = sanitizeUtf16Text(item, 64);
        if (cleaned && !seen.has(cleaned.toLowerCase())) {
          seen.add(cleaned.toLowerCase());
          next.push(cleaned);
        }
      }
      groupAliases = next.length > 0 ? next : undefined;
    }
  }

  const tools: ExternalMcpToolEntry[] = [];
  for (const rawTool of rawTools) {
    if (!rawTool || typeof rawTool !== 'object' || Array.isArray(rawTool)) continue;
    const t = rawTool as Record<string, unknown>;
    const name = typeof t.name === 'string' ? t.name : '';
    if (!EXTERNAL_MCP_TOOL_NAME_PATTERN.test(name)) continue;
    const description = typeof t.description === 'string'
      ? sanitizeUtf16Text(t.description, EXTERNAL_MCP_MAX_DESCRIPTION_LENGTH)
      : '';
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
 * Mirror `enforce_catalog_limits` in `crates/imcodes-edge/src/external_mcp.rs`:
 * sort deterministically, enforce per-source and per-node tool/source/byte caps,
 * and roll back claimed tool names whenever a source would push the catalog over
 * `EXTERNAL_MCP_MAX_CATALOG_BYTES` so smaller healthy sources remain exposed.
 */
export function enforceExternalMcpCatalogLimits(
  candidates: readonly DiscoveredSourceRecord[],
): DiscoveredSourceRecord[] {
  const sorted = [...candidates].sort((a, b) => compareAsciiCodeUnits(a.descriptor.sourceId, b.descriptor.sourceId));
  const kept: DiscoveredSourceRecord[] = [];
  const seenSourceIds = new Set<string>();
  const seenToolNames = new Set<string>();
  let totalTools = 0;

  for (const candidate of sorted) {
    if (kept.length >= EXTERNAL_MCP_MAX_SOURCES_PER_NODE) break;
    const sourceId = candidate.descriptor.sourceId;
    if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(sourceId) || seenSourceIds.has(sourceId)) continue;
    const remainingNode = EXTERNAL_MCP_MAX_TOOLS_PER_NODE - totalTools;
    if (remainingNode <= 0) break;

    const sourceCap = Math.min(EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE, remainingNode);
    const sortedTools = [...candidate.catalog.tools].sort((a, b) => compareAsciiCodeUnits(a.name, b.name));
    const acceptedTools: ExternalMcpToolEntry[] = [];
    const claimedHere: string[] = [];

    for (const tool of sortedTools) {
      if (acceptedTools.length >= sourceCap) break;
      if (!EXTERNAL_MCP_TOOL_NAME_PATTERN.test(tool.name) || seenToolNames.has(tool.name)) continue;
      const schemaCheck = validateExternalMcpJsonSchema(tool.inputSchema, true);
      if (!schemaCheck.ok) continue;
      const desc = sanitizeUtf16Text(tool.description, EXTERNAL_MCP_MAX_DESCRIPTION_LENGTH);
      if (!desc) continue;
      claimedHere.push(tool.name);
      seenToolNames.add(tool.name);
      acceptedTools.push({
        ...tool,
        description: desc,
        inputSchema: schemaCheck.value,
      });
    }

    if (acceptedTools.length === 0) continue;

    const sanitizedAliases = candidate.catalog.group.aliases?.slice(0, EXTERNAL_MCP_MAX_ALIASES_PER_GROUP);
    const nextRecord: DiscoveredSourceRecord = {
      descriptor: candidate.descriptor,
      endpoint: candidate.endpoint,
      catalog: {
        sourceId,
        group: {
          id: candidate.catalog.group.id,
          summary: sanitizeUtf16Text(candidate.catalog.group.summary, EXTERNAL_MCP_MAX_SUMMARY_LENGTH),
          ...(sanitizedAliases && sanitizedAliases.length > 0 ? { aliases: sanitizedAliases } : {}),
        },
        tools: acceptedTools,
      },
    };
    kept.push(nextRecord);
    const frame: ExternalMcpCatalogFrame = {
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources: kept.map((entry) => entry.catalog),
    };
    const serializedBytes = utf8ByteLength(canonicalJsonStringify(frame));
    if (serializedBytes > EXTERNAL_MCP_MAX_CATALOG_BYTES) {
      kept.pop();
      for (const name of claimedHere) {
        seenToolNames.delete(name);
      }
      continue;
    }
    seenSourceIds.add(sourceId);
    totalTools += claimedHere.length;
  }

  return kept;
}

/**
 * Local FULL daemon External MCP host.
 *
 * Supervises declarative registrations under `<dir>/registrations/*.json` via in-process
 * `createStandardMcpExternalBridge` instances, discovers live local v1 IPC providers under
 * `<dir>/*.json` with full symlink/UID/PID/schema/budget verification, publishes
 * `external_mcp.catalog` (retrying on send failure), and proxies `external_mcp.invoke` -> `external_mcp.result`.
 */
export class ExternalMcpHost {
  private readonly dirOverride?: string;
  private readonly refreshIntervalMs: number;
  private readonly superviseRegistrations: boolean;
  private readonly send: ExternalMcpHostOptions['send'];
  private readonly reconnectInitialDelayMs?: number;
  private readonly reconnectMaxDelayMs?: number;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private runGeneration = 0;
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
    this.reconnectInitialDelayMs = options.reconnectInitialDelayMs;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs;
  }

  getCatalogSnapshot(): ExternalMcpCatalogFrame {
    const sources = [...this.discoveredBySource.values()]
      .sort((a, b) => compareAsciiCodeUnits(a.descriptor.sourceId, b.descriptor.sourceId))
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
    this.stopped = false;
    this.running = true;
    this.runGeneration += 1;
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
    if (validated.ok) {
      this.tryPublishCatalog(validated.value);
    }
    if (this.running && !this.stopped) {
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
    if (this.stopped) return;
    if (this.refreshInFlight) return this.refreshInFlight;
    const gen = this.runGeneration;
    const task = (async () => {
      const dir = resolveExternalMcpDir({ dirOverride: this.dirOverride });
      if (!dir || this.stopped || gen !== this.runGeneration) return;
      if (this.superviseRegistrations) {
        await this.reconcileRegistrations(dir, gen);
      }
      if (this.stopped || gen !== this.runGeneration) return;
      await this.scanAndPublish(dir, gen);
    })().finally(() => {
      if (this.refreshInFlight === task) {
        this.refreshInFlight = null;
      }
    });
    this.refreshInFlight = task;
    return task;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
    this.runGeneration += 1;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.cancelInflight();
    const bridges = [...this.supervisedBridges.values()];
    this.supervisedBridges.clear();
    await Promise.allSettled(bridges.map((entry) => entry.handle?.stop()));
    // Wait for any in-flight refresh to observe the incremented runGeneration and tear down late handles.
    if (this.refreshInFlight) {
      await this.refreshInFlight.catch(() => {});
    }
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

  private async reconcileRegistrations(dir: string, gen: number): Promise<void> {
    const registrations = await loadRawExternalMcpRegistrations({ dir });
    if (this.stopped || gen !== this.runGeneration) return;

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
    if (this.stopped || gen !== this.runGeneration) return;

    const liveExternalSourceIds = new Set(
      liveProviders
        .filter((p) => p.pidAlive && p.endpointPresent && p.descriptor.pid !== process.pid)
        .map((p) => p.sourceId),
    );
    for (const [sourceId, { reg, digest }] of desired) {
      if (this.stopped || gen !== this.runGeneration) return;
      const existing = this.supervisedBridges.get(sourceId);
      if (existing?.handle && existing.digest === digest) continue;
      if (!existing?.handle && liveExternalSourceIds.has(sourceId)) {
        continue;
      }
      if (existing && now < existing.retryAfter) continue;
      const backoffMs = existing
        ? Math.min(existing.backoffMs * 2, MAX_SUPERVISE_BACKOFF_MS)
        : INITIAL_SUPERVISE_BACKOFF_MS;
      try {
        const handle = await createBridgeFromRegistration(reg, dir, {
          autoReconnect: true,
          reconnectInitialDelayMs: this.reconnectInitialDelayMs,
          reconnectMaxDelayMs: this.reconnectMaxDelayMs,
          onDisconnected: () => {
            if (!this.stopped) void this.refreshNow();
          },
          onReconnected: () => {
            if (!this.stopped) void this.refreshNow();
          },
        });
        if (this.stopped || gen !== this.runGeneration) {
          // Host stopped or superseded while upstream initialized: close late handle immediately.
          await handle.stop().catch(() => {});
          return;
        }
        this.supervisedBridges.set(sourceId, {
          digest,
          handle,
          retryAfter: 0,
          backoffMs: INITIAL_SUPERVISE_BACKOFF_MS,
        });
      } catch (err) {
        if (this.stopped || gen !== this.runGeneration) return;
        logger.warn(
          { sourceId, stage: 'bridge_start', errorCode: sanitizeExternalMcpErrorCode(err, 'bridge_start_failed') },
          'ExternalMcpHost failed to start registered bridge',
        );
        this.supervisedBridges.set(sourceId, {
          digest,
          handle: null,
          retryAfter: now + backoffMs,
          backoffMs,
        });
      }
    }
  }

  private async scanAndPublish(dir: string, gen: number): Promise<void> {
    const dirCheck = await verifySecureExternalMcpDir(dir);
    if (this.stopped || gen !== this.runGeneration) return;
    if (!dirCheck.ok) {
      this.updateDiscoveredAndPublish([]);
      return;
    }

    let entries: string[];
    try {
      entries = await readdir(dirCheck.dir);
    } catch {
      if (this.stopped || gen !== this.runGeneration) return;
      this.updateDiscoveredAndPublish([]);
      return;
    }

    const uid = getCurrentUnixUid();
    const sorted = [...entries].sort().slice(0, EXTERNAL_MCP_MAX_SCAN_ENTRIES);
    const candidates: DiscoveredSourceRecord[] = [];

    for (const name of sorted) {
      if (this.stopped || gen !== this.runGeneration) return;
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

      const catalog = parseCandidateCatalogFromToolsList(descCheck.value, listRes.result);
      if (!catalog || catalog.tools.length === 0) continue;

      candidates.push({
        descriptor: descCheck.value,
        endpoint,
        catalog,
      });
    }

    if (this.stopped || gen !== this.runGeneration) return;
    const kept = enforceExternalMcpCatalogLimits(candidates);
    this.updateDiscoveredAndPublish(kept);
  }

  private updateDiscoveredAndPublish(kept: readonly DiscoveredSourceRecord[]): void {
    // Build the local invoke table strictly from the final accepted/validated snapshot.
    this.discoveredBySource.clear();
    for (const record of kept) {
      this.discoveredBySource.set(record.descriptor.sourceId, record);
    }
    const frame = this.getCatalogSnapshot();
    const validated = validateExternalMcpCatalogFrame(frame);
    if (!validated.ok) return;
    this.tryPublishCatalog(validated.value);
  }

  private tryPublishCatalog(frame: ExternalMcpCatalogFrame): void {
    const digest = createHash('sha256').update(canonicalJsonStringify(frame)).digest('hex');
    if (digest === this.lastPublishedDigest) return;
    try {
      const sent = this.send(frame);
      // Only record the digest when send actually succeeded so failed sends retry on the next refresh.
      if (sent !== false) {
        this.lastPublishedDigest = digest;
      }
    } catch {
      // Leave lastPublishedDigest unchanged so the next refresh retries publishing.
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
