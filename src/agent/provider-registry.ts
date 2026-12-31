// Provider registry — manages transport provider lifecycle
// For now only OpenClaw, but designed for future providers

import type { TransportProvider, ProviderConfig } from './transport-provider.js';
import { wireProviderToRelay, broadcastProviderStatus } from '../daemon/transport-relay.js';
import logger from '../util/logger.js';
import { CODEBUDDY_PROVIDER_IDS } from '../../shared/codebuddy.js';
import { HERMES_AGENT_PROVIDER_ID } from '../../shared/hermes-agent.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import { TRAE_CLI_PROVIDER_ID } from '../../shared/trae-cli.js';
import { DOUBAO_CLI_PROVIDER_ID } from '../../shared/doubao-cli.js';
import { clearTransportRestoreBackoffForProvider } from './transport-restore-backoff.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from '../../shared/agent-types.js';
import {
  clearProviderRetiring,
  isProviderRetiring,
  markProviderRetiring,
} from './provider-registry-state.js';

const providers = new Map<string, TransportProvider>();
const providerOps = new Map<string, Promise<void>>();
const sharedProviders = new WeakSet<TransportProvider>();
const fallbackOnlyProviders = new WeakSet<TransportProvider>();
const PROBE_CONNECT_ABORT_DISCONNECT_BOUND_MS = 2_000;

export interface EnsureProviderConnectedOptions {
  signal?: AbortSignal;
  /** True when connecting purely for a speculative probe (e.g. Welcome bootstrap). */
  probe?: boolean;
  /**
   * True when connecting solely for background compression or cloud-doc fallback.
   * Fallback-only connections stay registered as shared singletons (never disconnected
   * on backend switch), but are excluded from auto model selection so they cannot
   * self-promote and starve a recovering primary backend. Any later non-fallback,
   * non-probe `ensureProviderConnected` promotes the live instance automatically.
   */
  fallbackOnly?: boolean;
  /** Bound in ms for abort-triggered disconnect cleanup inside the registry lock. */
  cleanupTimeoutMs?: number;
}

interface PendingEnsureEntry {
  promise: Promise<TransportProvider>;
  waiters: number;
  sharedWaiters: number;
  nonFallbackWaiters: number;
  fallbackOnlyWaiters: number;
  connectAbort?: AbortController;
}
const pendingEnsureConnects = new Map<string, PendingEnsureEntry>();

function runSerialized<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = providerOps.get(id) ?? Promise.resolve();
  const task = prev.catch(() => {}).then(fn);
  const tail = task.then(() => undefined, () => undefined).finally(() => {
    if (providerOps.get(id) === tail) {
      providerOps.delete(id);
    }
  });
  providerOps.set(id, tail);
  return task;
}

/** ServerLink reference for sync pipeline — set by daemon startup. */
let _serverLink: { send(msg: object): void } | null = null;
export function setProviderRegistryServerLink(link: { send(msg: object): void }): void { _serverLink = link; }

export function getProvider(id: string): TransportProvider | undefined {
  return providers.get(id);
}

/**
 * Returns true iff `provider` is still the live, non-retiring instance registered for `id`.
 * `disconnectProviderUnlocked` marks the active instance retiring synchronously before awaiting
 * `provider.disconnect()` so concurrent launches and syncs cannot publish against a disconnecting gateway.
 */
export function isCurrentProvider(id: string, provider: TransportProvider): boolean {
  return providers.get(id) === provider && !isProviderRetiring(provider);
}

export function getAllProviders(): TransportProvider[] {
  return [...providers.values()];
}

export function listConnectedProviderIds(options?: { excludeFallbackOnly?: boolean }): string[] {
  const excludeFallbackOnly = options?.excludeFallbackOnly === true;
  return [...providers.values()]
    .filter((provider) => (
      isCurrentProvider(provider.id, provider)
      && (!excludeFallbackOnly || !fallbackOnlyProviders.has(provider))
    ))
    .map((provider) => provider.id);
}

export async function ensureProviderConnected(
  id: string,
  config: ProviderConfig = {},
  options?: EnsureProviderConnectedOptions,
): Promise<TransportProvider> {
  const isProbe = options?.probe === true;
  const isFallbackOnly = options?.fallbackOnly === true;
  const marksNonFallback = !isProbe && !isFallbackOnly;
  if (!providerOps.has(id) && providers.has(id)) {
    const existing = providers.get(id)!;
    if (!isProbe) {
      sharedProviders.add(existing);
    }
    if (marksNonFallback) {
      fallbackOnlyProviders.delete(existing);
    }
    return existing;
  }
  const signal = options?.signal;
  if (signal?.aborted) {
    throw new Error(`Provider ensure aborted: ${id}`);
  }
  let entry = pendingEnsureConnects.get(id);
  if (!entry) {
    const created: PendingEnsureEntry = {
      promise: null!,
      waiters: 0,
      sharedWaiters: 0,
      nonFallbackWaiters: 0,
      fallbackOnlyWaiters: 0,
    };
    const pending = runSerialized(id, async () => {
      if (created.waiters <= 0) {
        if (pendingEnsureConnects.get(id) === created) {
          pendingEnsureConnects.delete(id);
        }
        throw new Error(`Provider ensure superseded before connect: ${id}`);
      }
      const current = providers.get(id);
      if (current) {
        if (created.sharedWaiters > 0) {
          sharedProviders.add(current);
        }
        if (created.nonFallbackWaiters > 0) {
          fallbackOnlyProviders.delete(current);
        }
        return current;
      }
      const connectAbort = new AbortController();
      created.connectAbort = connectAbort;
      if (created.waiters <= 0) {
        connectAbort.abort();
      }
      await connectProviderUnlocked(id, config, {
        signal: connectAbort.signal,
        markShared: () => created.sharedWaiters > 0,
        markFallbackOnly: () => created.nonFallbackWaiters === 0 && created.fallbackOnlyWaiters > 0,
        cleanupTimeoutMs: options?.cleanupTimeoutMs,
      });
      const connected = providers.get(id);
      if (!connected) throw new Error(`Provider failed to connect: ${id}`);
      if (created.sharedWaiters > 0) {
        sharedProviders.add(connected);
      }
      if (created.nonFallbackWaiters > 0) {
        fallbackOnlyProviders.delete(connected);
      }
      return connected;
    }).finally(() => {
      if (pendingEnsureConnects.get(id) === created) {
        pendingEnsureConnects.delete(id);
      }
    });
    created.promise = pending;
    // Prevent unhandled rejection when all aborted callers leave before queued execution.
    pending.catch(() => {});
    pendingEnsureConnects.set(id, created);
    entry = created;
  }

  const activeEntry = entry;
  activeEntry.waiters += 1;
  if (!isProbe) {
    activeEntry.sharedWaiters += 1;
  }
  if (marksNonFallback) {
    activeEntry.nonFallbackWaiters += 1;
  } else if (isFallbackOnly) {
    activeEntry.fallbackOnlyWaiters += 1;
  }
  const releaseWaiter = () => {
    activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
    if (!isProbe) {
      activeEntry.sharedWaiters = Math.max(0, activeEntry.sharedWaiters - 1);
    }
    if (marksNonFallback) {
      activeEntry.nonFallbackWaiters = Math.max(0, activeEntry.nonFallbackWaiters - 1);
    } else if (isFallbackOnly) {
      activeEntry.fallbackOnlyWaiters = Math.max(0, activeEntry.fallbackOnlyWaiters - 1);
    }
  };
  if (!signal) {
    try {
      const resolved = await activeEntry.promise;
      if (!isProbe) {
        sharedProviders.add(resolved);
      }
      if (marksNonFallback) {
        fallbackOnlyProviders.delete(resolved);
      }
      return resolved;
    } finally {
      releaseWaiter();
    }
  }

  return await new Promise<TransportProvider>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      releaseWaiter();
      if (activeEntry.waiters === 0) {
        if (pendingEnsureConnects.get(id) === activeEntry) {
          pendingEnsureConnects.delete(id);
        }
        activeEntry.connectAbort?.abort();
      }
      reject(new Error(`Provider ensure aborted: ${id}`));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    activeEntry.promise.then(
      (provider) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        releaseWaiter();
        if (!isProbe) {
          sharedProviders.add(provider);
        }
        if (marksNonFallback) {
          fallbackOnlyProviders.delete(provider);
        }
        resolve(provider);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        releaseWaiter();
        reject(err);
      },
    );
  });
}

async function boundedPromise(promise: Promise<unknown>, timeoutMs?: number): Promise<void> {
  if (!(timeoutMs && timeoutMs > 0)) {
    await promise;
    return;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function raceConnectAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => Error,
): Promise<T> {
  if (!signal) return await promise;
  if (signal.aborted) {
    throw onAbort();
  }
  return await new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      signal.removeEventListener('abort', handleAbort);
      reject(onAbort());
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', handleAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', handleAbort);
        reject(err);
      },
    );
  });
}

async function connectProviderUnlocked(
  id: string,
  config: ProviderConfig,
  opts?: { signal?: AbortSignal; markShared?: () => boolean; markFallbackOnly?: () => boolean; cleanupTimeoutMs?: number },
): Promise<void> {
  if (opts?.signal?.aborted) {
    throw new Error(`Provider ensure aborted: ${id}`);
  }
  // If already connected, disconnect first
  if (providers.has(id)) {
    await disconnectProviderUnlocked(id);
  }
  if (opts?.signal?.aborted) {
    throw new Error(`Provider ensure aborted: ${id}`);
  }

  const provider = await createProvider(id, config);
  const cleanupBoundMs = opts?.cleanupTimeoutMs ?? PROBE_CONNECT_ABORT_DISCONNECT_BOUND_MS;
  if (opts?.signal?.aborted) {
    await boundedPromise(Promise.resolve(provider.disconnect()).catch(() => {}), cleanupBoundMs);
    throw new Error(`Provider ensure aborted: ${id}`);
  }
  let connectSettled = false;
  const connectPromise = Promise.resolve(provider.connect(config)).finally(() => {
    connectSettled = true;
  });
  try {
    await raceConnectAbort(connectPromise, opts?.signal, () => {
      if (!connectSettled) {
        void Promise.resolve(provider.disconnect()).catch(() => {});
        void connectPromise.then(
          () => Promise.resolve(provider.disconnect()).catch(() => {}),
          () => {},
        );
      }
      return new Error(`Provider ensure aborted: ${id}`);
    });
    if (opts?.signal?.aborted) {
      throw new Error(`Provider ensure aborted: ${id}`);
    }
  } catch (err) {
    await boundedPromise(
      Promise.resolve(provider.disconnect()).catch(() => {}),
      opts?.signal?.aborted ? cleanupBoundMs : undefined,
    );
    throw err;
  }
  clearProviderRetiring(provider);
  if (opts?.markShared?.() ?? true) {
    sharedProviders.add(provider);
  }
  if (opts?.markFallbackOnly?.()) {
    fallbackOnlyProviders.add(provider);
  } else {
    fallbackOnlyProviders.delete(provider);
  }
  providers.set(id, provider);
  // A reconnected provider may now be able to do what it could not before.
  clearTransportRestoreBackoffForProvider(id);
  wireProviderToRelay(provider);

  // Materialize OC sessions before broadcasting status (sessions appear before catalog)
  if (id === 'openclaw' && !_serverLink) {
    logger.warn('connectProvider: _serverLink is null — oc-sync skipped (WS not connected yet?)');
  }
  if (id === 'openclaw' && _serverLink) {
    try {
      const { syncOcSessions } = await import('../daemon/oc-session-sync.js');
      await syncOcSessions(_serverLink as any, { connectTimeProvider: provider });
    } catch (err) {
      logger.warn({ err }, 'OC session auto-sync failed — continuing without materialization');
    }
  }

  broadcastProviderStatus(id, true);
  logger.info({ provider: id }, 'Provider connected');

  // Persist config so autoReconnectProviders can restore on daemon restart
  if (id === 'openclaw' && config.url && config.token) {
    import('./openclaw-config.js')
      .then(({ saveConfig }) => saveConfig({ url: config.url!, token: config.token! }))
      .catch((e) => logger.warn({ err: e }, 'Failed to persist openclaw config'));
  }
}

export function connectProvider(id: string, config: ProviderConfig): Promise<void> {
  // Invalidate any older ensureProviderConnected coalescer so subsequent ensure callers
  // wait behind this explicit reconnect rather than resolving with a superseded instance.
  pendingEnsureConnects.delete(id);
  return runSerialized(id, () => connectProviderUnlocked(id, config));
}

async function disconnectProviderUnlocked(id: string): Promise<void> {
  const provider = providers.get(id);
  if (!provider) return;
  markProviderRetiring(provider);
  try {
    await provider.disconnect();
  } finally {
    if (providers.get(id) === provider) {
      providers.delete(id);
    }
    broadcastProviderStatus(id, false);
    logger.info({ provider: id }, 'Provider disconnected');
  }
}

export function disconnectProvider(id: string): Promise<void> {
  // Invalidate any older ensureProviderConnected coalescer so subsequent ensure callers
  // see the post-disconnect boundary rather than reusing a about-to-be-disconnected handle.
  pendingEnsureConnects.delete(id);
  return runSerialized(id, () => disconnectProviderUnlocked(id));
}

/**
 * Disconnects a probe-created provider instance ONLY if it is still the registered instance
 * for `id` AND has not been acquired by any non-probe caller (`sharedProviders`).
 */
export function disconnectOwnedProbeProvider(
  id: string,
  expectedProvider: Pick<TransportProvider, 'listModels'>,
  cleanupTimeoutMs = PROBE_CONNECT_ABORT_DISCONNECT_BOUND_MS,
): Promise<void> {
  return runSerialized(id, async () => {
    const current = providers.get(id);
    if (!current || current !== (expectedProvider as TransportProvider)) {
      return;
    }
    if (sharedProviders.has(current)) {
      return;
    }
    markProviderRetiring(current);
    // Detach immediately before bounded disconnect so late teardown neither holds
    // runSerialized past cleanupTimeoutMs nor mutates/deletes a replacement instance.
    if (providers.get(id) === current) {
      providers.delete(id);
    }
    broadcastProviderStatus(id, false);
    const disconnectPromise = Promise.resolve(current.disconnect())
      .catch(() => {})
      .finally(() => {
        logger.info({ provider: id }, 'Provider disconnected');
      });
    await boundedPromise(disconnectPromise, cleanupTimeoutMs);
  });
}

export async function disconnectAll(): Promise<void> {
  const ids = new Set([...providers.keys(), ...providerOps.keys()]);
  await Promise.all([...ids].map((id) => disconnectProvider(id)));
}

async function createProvider(id: string, config: ProviderConfig): Promise<TransportProvider> {
  switch (id) {
    case 'openclaw': {
      const { OpenClawProvider } = await import('./providers/openclaw.js');
      return new OpenClawProvider();
    }
    case 'qwen': {
      const { QwenProvider } = await import('./providers/qwen.js');
      return new QwenProvider();
    }
    case 'kimi-sdk': {
      const { KimiV2Provider } = await import('./providers/kimi-v2.js');
      return new KimiV2Provider();
    }
    case HERMES_AGENT_PROVIDER_ID: {
      const { HermesAcpProvider } = await import('./providers/hermes-acp.js');
      return new HermesAcpProvider();
    }
    case 'grok-sdk': {
      const { GrokSdkProvider } = await import('./providers/grok-sdk.js');
      return new GrokSdkProvider();
    }
    case AGY_SDK_PROVIDER_ID: {
      const { createAgyProvider } = await import('./providers/agy-acp.js');
      return createAgyProvider(config);
    }
    case 'claude-code-sdk': {
      const { ClaudeCodeSdkProvider } = await import('./providers/claude-code-sdk.js');
      return new ClaudeCodeSdkProvider();
    }
    case CLAUDE_CODE_CLI_SDK_AGENT_TYPE: {
      const { ClaudeCodeCliSdkProvider } = await import('./providers/claude-code-cli-sdk.js');
      return new ClaudeCodeCliSdkProvider();
    }
    case 'codex-sdk': {
      const { CodexSdkProvider } = await import('./providers/codex-sdk.js');
      return new CodexSdkProvider();
    }
    case 'qoder-sdk': {
      const { QoderSdkProvider } = await import('./providers/qoder-sdk.js');
      return new QoderSdkProvider();
    }
    case 'cursor-headless': {
      const { CursorAcpProvider } = await import('./providers/cursor-acp.js');
      return new CursorAcpProvider();
    }
    case 'copilot-sdk': {
      const { CopilotSdkProvider } = await import('./providers/copilot-sdk.js');
      return new CopilotSdkProvider();
    }
    case 'opencode-sdk': {
      const { OpenCodeSdkProvider } = await import('./providers/opencode-sdk.js');
      return new OpenCodeSdkProvider();
    }
    case 'deepseek-harness': {
      const { DeepseekHarnessProvider } = await import('./providers/deepseek-harness.js');
      return new DeepseekHarnessProvider();
    }
    case 'pi': {
      const { PiProvider } = await import('./providers/pi.js');
      return new PiProvider();
    }
    case 'muse-code-sdk': {
      const { MuseCodeSdkProvider } = await import('./providers/muse-code-sdk.js');
      return new MuseCodeSdkProvider();
    }
    case CODEBUDDY_PROVIDER_IDS.CHINA: {
      const { CodeBuddyChinaProvider } = await import('./providers/codebuddy.js');
      return new CodeBuddyChinaProvider();
    }
    case CODEBUDDY_PROVIDER_IDS.INTERNATIONAL: {
      const { CodeBuddyInternationalProvider } = await import('./providers/codebuddy.js');
      return new CodeBuddyInternationalProvider();
    }
    case TRAE_CLI_PROVIDER_ID: {
      const { TraeCliProvider } = await import('./providers/trae-cli.js');
      return new TraeCliProvider();
    }
    case DOUBAO_CLI_PROVIDER_ID: {
      const { DoubaoCliProvider } = await import('./providers/doubao-cli.js');
      return new DoubaoCliProvider();
    }
    default:
      throw new Error(`Unknown provider: ${id}`);
  }
}
