import pg from 'pg';
import type { Database } from '../db/client.js';
import type { ClusterPubSubBus } from '../enterprise-contract.js';
import logger from '../util/logger.js';

export const PG_CLUSTER_PUBSUB_MAX_CHANNEL_BYTES = 63;
export const PG_CLUSTER_PUBSUB_MAX_PAYLOAD_BYTES = 7900;

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_LISTEN_TIMEOUT_MS = 5_000;
const DEFAULT_RECONNECT_INITIAL_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;

export interface PgPubSubNotification {
  channel: string;
  payload?: string;
}

export interface PgPubSubListenerClient {
  connect(): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<unknown>;
  end(): Promise<unknown>;
  on(event: 'notification', listener: (notification: PgPubSubNotification) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
}

export interface PostgresClusterPubSubBusOptions {
  connectTimeoutMs?: number;
  listenTimeoutMs?: number;
  reconnectInitialMs?: number;
  reconnectMaxMs?: number;
  createClient?: (connectionString: string) => PgPubSubListenerClient;
}

export function isPostgresConnectionString(connectionString: string | null | undefined): boolean {
  return typeof connectionString === 'string' && /^postgres(?:ql)?:\/\//i.test(connectionString.trim());
}

/** Validate a PostgreSQL LISTEN/NOTIFY channel name (1..63 UTF-8 bytes, no NUL). */
export function validatePgPubSubChannel(channel: string): string {
  if (typeof channel !== 'string' || channel.length === 0) {
    throw new Error('PostgreSQL pub/sub channel must be a non-empty string');
  }
  if (channel.includes('\0')) {
    throw new Error('PostgreSQL pub/sub channel must not contain NUL bytes');
  }
  const byteLen = Buffer.byteLength(channel, 'utf8');
  if (byteLen > PG_CLUSTER_PUBSUB_MAX_CHANNEL_BYTES) {
    throw new Error(
      `PostgreSQL pub/sub channel exceeds ${PG_CLUSTER_PUBSUB_MAX_CHANNEL_BYTES} UTF-8 bytes (got ${byteLen})`,
    );
  }
  return channel;
}

/** Double-quote a validated PostgreSQL identifier so dotted names and embedded quotes are safe. */
export function quotePgIdentifier(identifier: string): string {
  const valid = validatePgPubSubChannel(identifier);
  return `"${valid.replace(/"/g, '""')}"`;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  const ms = Math.max(1, Math.trunc(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`PostgresClusterPubSubBus ${label} timed out after ${ms}ms`));
    }, ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Built-in OSS PostgreSQL LISTEN/NOTIFY implementation of `ClusterPubSubBus`.
 * Uses a single dedicated `pg.Client` for `LISTEN` (never sharing the query pool)
 * and publishes via `SELECT pg_notify($1, $2)` on the provided `Database`.
 */
export class PostgresClusterPubSubBus implements ClusterPubSubBus {
  private readonly connectTimeoutMs: number;
  private readonly listenTimeoutMs: number;
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;
  private readonly createClient: (connectionString: string) => PgPubSubListenerClient;

  private readonly subscribers = new Map<string, Set<(payload: string) => void>>();
  private readonly listenedChannels = new Set<string>();
  private client: PgPubSubListenerClient | null = null;
  private connected = false;
  private stopped = true;
  private generation = 0;
  private podId: string | null = null;
  private connectPromise: Promise<void> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs: number;

  constructor(
    private readonly db: Pick<Database, 'execute'>,
    private readonly connectionString: string,
    options?: PostgresClusterPubSubBusOptions,
  ) {
    this.connectTimeoutMs = options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.listenTimeoutMs = options?.listenTimeoutMs ?? DEFAULT_LISTEN_TIMEOUT_MS;
    this.reconnectInitialMs = Math.max(10, options?.reconnectInitialMs ?? DEFAULT_RECONNECT_INITIAL_MS);
    this.reconnectMaxMs = Math.max(this.reconnectInitialMs, options?.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.reconnectDelayMs = this.reconnectInitialMs;
    this.createClient = options?.createClient ?? ((connStr) => (
      new pg.Client({ connectionString: connStr }) as unknown as PgPubSubListenerClient
    ));
  }

  async publish(channel: string, payload: string): Promise<void> {
    const validChannel = validatePgPubSubChannel(channel);
    if (typeof payload !== 'string') {
      throw new Error('PostgreSQL pub/sub payload must be a string');
    }
    const payloadBytes = Buffer.byteLength(payload, 'utf8');
    if (payloadBytes > PG_CLUSTER_PUBSUB_MAX_PAYLOAD_BYTES) {
      logger.warn(
        { channel: validChannel, payloadBytes, maxBytes: PG_CLUSTER_PUBSUB_MAX_PAYLOAD_BYTES, podId: this.podId },
        'PostgresClusterPubSubBus rejected oversized NOTIFY payload',
      );
      throw new Error(
        `PostgreSQL pub/sub payload exceeds ${PG_CLUSTER_PUBSUB_MAX_PAYLOAD_BYTES} UTF-8 bytes (got ${payloadBytes})`,
      );
    }
    await this.db.execute('SELECT pg_notify($1, $2)', [validChannel, payload]);
  }

  async subscribe(
    channel: string,
    handler: (payload: string) => void,
  ): Promise<() => Promise<void>> {
    const validChannel = validatePgPubSubChannel(channel);
    let handlers = this.subscribers.get(validChannel);
    const isFirst = !handlers;
    if (!handlers) {
      handlers = new Set();
      this.subscribers.set(validChannel, handlers);
    }
    handlers.add(handler);

    if (isFirst && this.client && this.connected && !this.stopped) {
      await this.listenChannelSafe(this.client, validChannel);
    }

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) return;
      unsubscribed = true;
      const set = this.subscribers.get(validChannel);
      if (!set) return;
      set.delete(handler);
      if (set.size > 0) return;
      this.subscribers.delete(validChannel);
      const wasListened = this.listenedChannels.delete(validChannel);
      if (wasListened && this.client && this.connected && !this.stopped) {
        const client = this.client;
        try {
          await withTimeout(
            Promise.resolve(client.query(`UNLISTEN ${quotePgIdentifier(validChannel)}`)),
            this.listenTimeoutMs,
            `UNLISTEN ${validChannel}`,
          );
        } catch (err) {
          logger.warn(
            { err, channel: validChannel, podId: this.podId },
            'PostgresClusterPubSubBus UNLISTEN failed (non-fatal)',
          );
        }
      }
    };
  }

  async start(podId?: string): Promise<void> {
    if (podId?.trim()) {
      this.podId = podId.trim();
    }
    if (!this.stopped) {
      if (this.connected) return;
      if (this.connectPromise) {
        await this.connectPromise;
        return;
      }
    }
    this.stopped = false;
    this.clearReconnectTimer();
    const run = this.connect();
    this.connectPromise = run;
    try {
      await run;
    } finally {
      if (this.connectPromise === run) {
        this.connectPromise = null;
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    this.generation += 1;
    this.clearReconnectTimer();
    this.subscribers.clear();
    this.listenedChannels.clear();
    const client = this.client;
    this.client = null;
    if (client) {
      await this.retireClient(client);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async retireClient(client: PgPubSubListenerClient): Promise<void> {
    try {
      await withTimeout(
        Promise.resolve(client.end()).catch(() => undefined),
        this.listenTimeoutMs,
        'client.end()',
      );
    } catch {
      // Best-effort teardown; never block shutdown or reconnect indefinitely.
    }
  }

  private dispatchNotification(notification: PgPubSubNotification): void {
    if (this.stopped) return;
    if (typeof notification.channel !== 'string' || typeof notification.payload !== 'string') return;
    const handlers = this.subscribers.get(notification.channel);
    if (!handlers || handlers.size === 0) return;
    for (const handler of [...handlers]) {
      try {
        const result = handler(notification.payload) as unknown;
        if (result && typeof (result as Promise<unknown>).catch === 'function') {
          void (result as Promise<unknown>).catch((err) => {
            logger.warn(
              { err, channel: notification.channel, podId: this.podId },
              'PostgresClusterPubSubBus subscriber rejected asynchronously',
            );
          });
        }
      } catch (err) {
        logger.warn(
          { err, channel: notification.channel, podId: this.podId },
          'PostgresClusterPubSubBus subscriber threw synchronously',
        );
      }
    }
  }

  private async listenChannelSafe(
    client: PgPubSubListenerClient,
    channel: string,
    expectedGen: number = this.generation,
  ): Promise<boolean> {
    if (this.stopped || this.generation !== expectedGen || this.client !== client || !this.connected) return false;
    if (this.listenedChannels.has(channel)) return true;
    const quoted = quotePgIdentifier(channel);
    try {
      await withTimeout(
        Promise.resolve(client.query(`LISTEN ${quoted}`)),
        this.listenTimeoutMs,
        `LISTEN ${channel}`,
      );
      if (!this.stopped && this.generation === expectedGen && this.client === client && this.subscribers.has(channel)) {
        this.listenedChannels.add(channel);
      } else if (!this.stopped && this.generation === expectedGen && this.client === client && !this.subscribers.has(channel)) {
        void withTimeout(
          Promise.resolve(client.query(`UNLISTEN ${quoted}`)),
          this.listenTimeoutMs,
          `UNLISTEN ${channel}`,
        ).catch(() => undefined);
      }
      return true;
    } catch (err) {
      logger.warn(
        { err, channel, podId: this.podId },
        'PostgresClusterPubSubBus LISTEN failed — scheduling reconnect',
      );
      if (this.generation === expectedGen && this.client === client && !this.stopped) {
        void this.handleDisconnect(client, expectedGen);
      }
      return false;
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const gen = ++this.generation;
    const client = this.createClient(this.connectionString);
    this.client = client;
    this.connected = false;
    this.listenedChannels.clear();

    client.on('notification', (notification) => {
      if (this.generation !== gen || this.client !== client || this.stopped) return;
      this.dispatchNotification(notification);
    });
    client.on('error', (err) => {
      if (this.generation !== gen || this.client !== client || this.stopped) return;
      logger.warn({ err, podId: this.podId }, 'PostgresClusterPubSubBus LISTEN client error');
      void this.handleDisconnect(client, gen);
    });
    client.on('end', () => {
      if (this.generation !== gen || this.client !== client || this.stopped) return;
      logger.warn({ podId: this.podId }, 'PostgresClusterPubSubBus LISTEN connection closed — reconnecting');
      void this.handleDisconnect(client, gen);
    });

    try {
      await withTimeout(Promise.resolve(client.connect()), this.connectTimeoutMs, 'connect');
      if (this.stopped || this.generation !== gen || this.client !== client) {
        if (this.client === client) this.client = null;
        await this.retireClient(client);
        return;
      }
      this.connected = true;

      // Re-LISTEN all subscribed channels, looping once more if new subscriptions
      // arrived while earlier LISTEN calls were in flight.
      while (!this.stopped && this.generation === gen && this.client === client && this.connected) {
        const pending = [...this.subscribers.keys()].filter((ch) => !this.listenedChannels.has(ch));
        if (pending.length === 0) break;
        for (const ch of pending) {
          const ok = await this.listenChannelSafe(client, ch, gen);
          if (!ok) return;
        }
      }
      // Reset exponential backoff ONLY after the full re-LISTEN pass succeeds
      // for this generation; repeated connect-OK + LISTEN-fail must keep backing off.
      if (!this.stopped && this.generation === gen && this.client === client && this.connected) {
        this.reconnectDelayMs = this.reconnectInitialMs;
      }
    } catch (err) {
      logger.warn(
        { err, podId: this.podId, retryInMs: this.reconnectDelayMs },
        'PostgresClusterPubSubBus connect failed — scheduling reconnect',
      );
      if (this.client === client) {
        this.client = null;
        this.connected = false;
        this.listenedChannels.clear();
      }
      await this.retireClient(client);
      if (!this.stopped && this.generation === gen && !this.client) {
        this.scheduleReconnect(gen);
      }
    }
  }

  private async handleDisconnect(client: PgPubSubListenerClient, expectedGen: number = this.generation): Promise<void> {
    if (this.generation !== expectedGen || this.client !== client) return;
    this.client = null;
    this.connected = false;
    this.listenedChannels.clear();
    await this.retireClient(client);
    if (!this.stopped && this.generation === expectedGen && !this.client) {
      this.scheduleReconnect(expectedGen);
    }
  }

  private scheduleReconnect(expectedGen: number = this.generation): void {
    if (this.stopped || this.generation !== expectedGen || this.client || this.reconnectTimer) return;
    const delayMs = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectMaxMs, this.reconnectDelayMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || this.generation !== expectedGen || this.client) return;
      const run = this.connect();
      this.connectPromise = run;
      void run.finally(() => {
        if (this.connectPromise === run) {
          this.connectPromise = null;
        }
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }
}

export interface ResolvedClusterPubSubBus {
  bus: ClusterPubSubBus | null;
  fallbackBus: PostgresClusterPubSubBus | null;
}

/**
 * Prefer an externally supplied `ClusterPubSubBus` plugin when present.
 * Otherwise, fall back to a single built-in `PostgresClusterPubSubBus`
 * when `connectionString` is a PostgreSQL URL.
 */
export function resolveClusterPubSubBusForStartup(
  db: Pick<Database, 'execute'>,
  connectionString: string | null | undefined,
  externalBus: ClusterPubSubBus | null,
  options?: PostgresClusterPubSubBusOptions,
): ResolvedClusterPubSubBus {
  if (externalBus) {
    return { bus: externalBus, fallbackBus: null };
  }
  if (!isPostgresConnectionString(connectionString)) {
    return { bus: null, fallbackBus: null };
  }
  const fallbackBus = new PostgresClusterPubSubBus(db, connectionString!.trim(), options);
  return { bus: fallbackBus, fallbackBus };
}
