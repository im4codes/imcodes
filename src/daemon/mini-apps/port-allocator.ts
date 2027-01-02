/**
 * Conflict-free loopback port allocator for local Mini-Apps (18400-18999).
 * Checks both registry reservations and real OS binding on 127.0.0.1.
 */
import net from 'node:net';
import {
  MINI_APPS_LOOPBACK_HOST,
  MINI_APPS_PORT_RANGE,
  MiniAppError,
  type MiniAppPortChangeEvent,
} from '../../../shared/mini-apps.js';
import type { MiniAppStore } from './store.js';

export type MiniAppPortProbe = (port: number, host: string) => Promise<boolean>;

export async function probeLoopbackPortFree(
  port: number,
  host: string = MINI_APPS_LOOPBACK_HOST,
): Promise<boolean> {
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
    server.listen({ port, host, exclusive: true });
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
  private readonly host: string;
  private readonly probePort: MiniAppPortProbe;
  private readonly onPortChanged?: (event: MiniAppPortChangeEvent) => void;
  private opQueue: Promise<unknown> = Promise.resolve();

  constructor(options: MiniAppPortAllocatorOptions) {
    this.store = options.store;
    this.minPort = options.minPort ?? MINI_APPS_PORT_RANGE.MIN;
    this.maxPort = options.maxPort ?? MINI_APPS_PORT_RANGE.MAX;
    this.host = options.host ?? MINI_APPS_LOOPBACK_HOST;
    this.probePort = options.probePort ?? probeLoopbackPortFree;
    this.onPortChanged = options.onPortChanged;
    if (this.minPort < 1 || this.maxPort > 65535 || this.minPort > this.maxPort) {
      throw new MiniAppError('internal_error', `Invalid mini-app port range: ${this.minPort}-${this.maxPort}`);
    }
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn, fn);
    this.opQueue = run.catch(() => undefined);
    return run;
  }

  private inRange(port: number | undefined): port is number {
    return typeof port === 'number' && Number.isInteger(port) && port >= this.minPort && port <= this.maxPort;
  }

  async allocatePort(appId: string, opts: AllocatePortOptions = {}): Promise<AllocatePortResult> {
    return this.serialize(async () => {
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
          // App may not exist yet during createApp() pre-allocation.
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
      if (changed && opts.persist !== false) {
        try {
          await this.store.updateApp(appId, { port: chosen });
        } catch {
          // App might not be persisted yet when called before createApp().
        }
      }
      if (changed) {
        this.onPortChanged?.({
          appId,
          previousPort: basePrevious,
          port: chosen,
          timestamp: Date.now(),
        });
      }

      return {
        port: chosen,
        ...(basePrevious !== undefined ? { previousPort: basePrevious } : {}),
        changed,
      };
    });
  }
}
