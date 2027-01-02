/**
 * Conflict-free loopback port allocator for local Mini-Apps (18400-18999).
 * Strictly enforces 127.0.0.1 binding and the canonical port range, and holds
 * a single allocation queue across check, persistence, and event emission.
 */
import net from 'node:net';
import {
  MINI_APPS_LOOPBACK_HOST,
  MINI_APPS_PORT_RANGE,
  MiniAppError,
  isValidMiniAppPort,
  type MiniAppPortChangeEvent,
} from '../../../shared/mini-apps.js';
import type { MiniAppStore } from './store.js';

export type MiniAppPortProbe = (port: number, host: string) => Promise<boolean>;

export function assertLoopbackHost(host: string | undefined): typeof MINI_APPS_LOOPBACK_HOST {
  if (host !== undefined && host !== MINI_APPS_LOOPBACK_HOST) {
    throw new MiniAppError('invalid_manifest', `Mini-apps host must be strictly ${MINI_APPS_LOOPBACK_HOST}`);
  }
  return MINI_APPS_LOOPBACK_HOST;
}

export async function probeLoopbackPortFree(
  port: number,
  host: string = MINI_APPS_LOOPBACK_HOST,
): Promise<boolean> {
  assertLoopbackHost(host);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  return await new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.unref();
    let settled = false;
    const finish = (free: boolean) => {
      if (settled) return;
      settled = true;
      resolve(free);
    };
    server.once('error', () => finish(false));
    server.once('listening', () => {
      server.close(() => finish(true));
    });
    server.listen({ port, host: MINI_APPS_LOOPBACK_HOST, exclusive: true });
  });
}

export interface MiniAppPortAllocatorOptions {
  store: MiniAppStore;
  minPort?: number;
  maxPort?: number;
  host?: string;
  probePort?: MiniAppPortProbe;
  onPortChanged?: (event: MiniAppPortChangeEvent) => void;
}

export interface AllocatePortOptions {
  preferredPort?: number;
  excludedPorts?: ReadonlySet<number>;
  persist?: boolean;
}

export interface AllocatePortResult {
  port: number;
  previousPort?: number;
  changed: boolean;
}

export class MiniAppPortAllocator {
  private readonly store: MiniAppStore;
  private readonly minPort: number;
  private readonly maxPort: number;
  private readonly host: typeof MINI_APPS_LOOPBACK_HOST;
  private readonly probePort: MiniAppPortProbe;
  private readonly onPortChanged?: (event: MiniAppPortChangeEvent) => void;
  private opQueue: Promise<unknown> = Promise.resolve();

  constructor(options: MiniAppPortAllocatorOptions) {
    this.store = options.store;
    this.host = assertLoopbackHost(options.host);
    this.minPort = options.minPort ?? MINI_APPS_PORT_RANGE.MIN;
    this.maxPort = options.maxPort ?? MINI_APPS_PORT_RANGE.MAX;
    this.probePort = options.probePort ?? probeLoopbackPortFree;
    this.onPortChanged = options.onPortChanged;
    if (
      !isValidMiniAppPort(this.minPort)
      || !isValidMiniAppPort(this.maxPort)
      || this.minPort > this.maxPort
    ) {
      throw new MiniAppError(
        'invalid_manifest',
        `Mini-app port range must be within ${MINI_APPS_PORT_RANGE.MIN}-${MINI_APPS_PORT_RANGE.MAX}`,
      );
    }
  }

  runLocked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn, fn);
    this.opQueue = run.catch(() => undefined);
    return run;
  }

  private inRange(port: number | undefined): port is number {
    return typeof port === 'number' && Number.isInteger(port) && port >= this.minPort && port <= this.maxPort;
  }

  private async selectPortUnlocked(
    appId: string,
    opts: AllocatePortOptions,
  ): Promise<{ chosen: number; basePrevious?: number; changed: boolean }> {
    const registry = await this.store.readRegistry();
    const reserved = new Set<number>(opts.excludedPorts ?? []);
    let previousPort: number | undefined;
    for (const [id, entry] of Object.entries(registry.apps)) {
      if (id === appId) {
        previousPort = entry.port;
      } else if (Number.isInteger(entry.port)) {
        reserved.add(entry.port);
      }
    }

    let persistedPort: number | undefined = previousPort;
    if (opts.persist !== false) {
      try {
        const manifest = await this.store.getApp(appId);
        if (manifest.port !== undefined) persistedPort = manifest.port;
      } catch {
        // Caller may invoke before manifest exists (e.g. createApp).
      }
    }

    const candidates: number[] = [];
    const seen = new Set<number>();
    const pushCandidate = (port: number | undefined) => {
      if (!this.inRange(port) || seen.has(port)) return;
      seen.add(port);
      candidates.push(port);
    };

    pushCandidate(opts.preferredPort);
    pushCandidate(persistedPort);
    for (let port = this.minPort; port <= this.maxPort; port += 1) {
      pushCandidate(port);
    }

    let chosen: number | null = null;
    for (const candidate of candidates) {
      if (reserved.has(candidate)) continue;
      if (await this.probePort(candidate, this.host)) {
        chosen = candidate;
        break;
      }
    }

    if (chosen === null) {
      throw new MiniAppError(
        'port_exhausted',
        `No free loopback port available in range ${this.minPort}-${this.maxPort} for mini-app ${appId}`,
      );
    }

    const basePrevious = persistedPort ?? opts.preferredPort;
    const changed = basePrevious !== undefined && basePrevious !== chosen;
    return { chosen, basePrevious, changed };
  }

  /**
   * Atomically selects a free port, invokes `commit(port)` while STILL holding
   * the allocation lock (preventing concurrent duplicate reservations), and
   * emits `onPortChanged` only after `commit` succeeds.
   */
  async allocateAndCommit<T>(
    appId: string,
    opts: AllocatePortOptions,
    commit: (allocation: AllocatePortResult) => Promise<T>,
  ): Promise<{ allocation: AllocatePortResult; value: T }> {
    return this.runLocked(async () => {
      const { chosen, basePrevious, changed } = await this.selectPortUnlocked(appId, opts);
      const allocation: AllocatePortResult = {
        port: chosen,
        ...(basePrevious !== undefined ? { previousPort: basePrevious } : {}),
        changed,
      };
      const value = await commit(allocation);
      if (changed && basePrevious !== undefined) {
        this.onPortChanged?.({
          appId,
          previousPort: basePrevious,
          port: chosen,
          timestamp: Date.now(),
        });
      }
      return { allocation, value };
    });
  }

  async allocatePort(appId: string, opts: AllocatePortOptions = {}): Promise<AllocatePortResult> {
    const { allocation } = await this.allocateAndCommit(appId, opts, async (alloc) => {
      if (alloc.changed && opts.persist !== false) {
        await this.store.updateApp(appId, { port: alloc.port });
      }
    });
    return allocation;
  }

  emitPortChanged(appId: string, previousPort: number, port: number): void {
    if (previousPort === port) return;
    this.onPortChanged?.({
      appId,
      previousPort,
      port,
      timestamp: Date.now(),
    });
  }
}
