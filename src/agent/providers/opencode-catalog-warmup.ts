export const OPENCODE_BUILTIN_PROVIDER_ID = 'opencode';
export const DEFAULT_EMBEDDED_CATALOG_WARMUP_MAX_WAIT_MS = 4_000;
export const DEFAULT_EMBEDDED_CATALOG_WARMUP_POLL_MS = 75;
export const EMBEDDED_CATALOG_LOCAL_PLUGIN_GRACE_MS = 1_500;

export interface OpenCodeCatalogWarmupClient {
  provider: {
    list: (input: { location: { directory: string } }) => Promise<{
      data?: ReadonlyArray<{ id?: string | null }> | null;
    } | null | undefined>;
  };
  model: {
    list: (input: { location: { directory: string } }) => Promise<{
      data?: ReadonlyArray<{ providerID?: string | null }> | null;
    } | null | undefined>;
  };
}

export interface WarmupOpenCodeEmbeddedCatalogOptions {
  directory: string;
  maxWaitMs?: number;
  pollMs?: number;
  graceMs?: number;
  signal: AbortSignal;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isFreeModelsDisabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env.OPENCODE_DISABLE_FREE_MODELS?.trim().toLowerCase() ?? '';
  return raw === '1' || raw === 'true';
}

/**
 * Poll the embedded OpenCode host's provider & model catalogs until either:
 * - Both catalogs are non-empty AND (`OPENCODE_DISABLE_FREE_MODELS` is enabled OR the
 *   built-in `opencode` provider & at least one `opencode/*` model have registered), OR
 * - A bounded grace window (`graceMs`) elapses after the first non-empty catalog snapshot
 *   (so custom configs that explicitly disable `opencode` never block for `maxWaitMs`), OR
 * - `maxWaitMs` expires, `signal` aborts, or a list RPC throws (fail-open).
 *
 * This prevents fast local plugins (such as cached Ollama discovery) from ending warmup
 * before the built-in `opencode` provider finishes registering `opencode/big-pickle`.
 */
export async function warmupOpenCodeEmbeddedCatalog(
  client: OpenCodeCatalogWarmupClient,
  options: WarmupOpenCodeEmbeddedCatalogOptions,
): Promise<void> {
  const now = options.now ?? Date.now;
  const sleepFn = options.sleep ?? abortableSleep;
  const env = options.env ?? process.env;
  const freeModelsDisabled = isFreeModelsDisabled(env);
  const maxWaitMs = Math.max(0, options.maxWaitMs ?? DEFAULT_EMBEDDED_CATALOG_WARMUP_MAX_WAIT_MS);
  const pollMs = Math.max(1, options.pollMs ?? DEFAULT_EMBEDDED_CATALOG_WARMUP_POLL_MS);
  const graceMs = Math.max(0, options.graceMs ?? EMBEDDED_CATALOG_LOCAL_PLUGIN_GRACE_MS);
  const warmupLocation = { directory: options.directory };
  const deadline = now() + maxWaitMs;
  let firstNonEmptyAt: number | null = null;

  while (now() < deadline && !options.signal.aborted) {
    try {
      const [providersRes, modelsRes] = await Promise.all([
        client.provider.list({ location: warmupLocation }),
        client.model.list({ location: warmupLocation }),
      ]);
      const providers = Array.isArray(providersRes?.data) ? providersRes.data : [];
      const models = Array.isArray(modelsRes?.data) ? modelsRes.data : [];
      if (providers.length > 0 && models.length > 0) {
        if (freeModelsDisabled) break;
        const hasBuiltinProvider = providers.some((p) => p?.id === OPENCODE_BUILTIN_PROVIDER_ID);
        const hasBuiltinModel = models.some((m) => m?.providerID === OPENCODE_BUILTIN_PROVIDER_ID);
        if (hasBuiltinProvider && hasBuiltinModel) break;
        if (firstNonEmptyAt === null) {
          firstNonEmptyAt = now();
        }
        if (now() - firstNonEmptyAt >= graceMs) break;
      }
    } catch {
      break;
    }
    if (options.signal.aborted) break;
    let remaining = deadline - now();
    if (firstNonEmptyAt !== null) {
      remaining = Math.min(remaining, graceMs - (now() - firstNonEmptyAt));
    }
    if (remaining <= 0) break;
    await sleepFn(Math.min(pollMs, remaining), options.signal);
  }
}
